import { randomUUID } from 'crypto';
import { isAxiosError } from 'axios';
import { logger } from '@librechat/data-schemas';
import { AuthType, ContentTypes, FileContext } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { HeldBalance } from '~/middleware/checkBalance';
import type { SaveBase64ImageParams } from '~/files/images';
import type { ImageCost, ImageUsage, Order } from './price';
import type { ImageResultParams } from './oai';
import { getSafeErrorMetadata, isDefiniteConnectFailure } from '~/utils/errors';
import { bulkWriteTransactions } from '~/agents/transactions';
import { readImageResult, EMPTY_IMAGE_MESSAGE } from './oai';
import { reserveCredits } from '~/middleware/checkBalance';
import { getOutboundTimeout } from '~/utils/timeouts';
import { getEditSource } from '~/files/area/artifact';
import { imageSaveFailure } from '~/files/feedback';
import { getBalanceConfig } from '~/app/config';
import { storedImages } from '~/files/delivery';
import { warnOnce } from '~/endpoints/address';
import { imagePrice } from './price';

export function imageUsage<T>(
  usage: T,
  agent: boolean,
  fields: { GEMINI_API_KEY?: string; GOOGLE_KEY?: string },
  env: NodeJS.ProcessEnv,
  config?: SaveBase64ImageParams['req']['config'],
): T | undefined {
  const name = fields.GEMINI_API_KEY ? 'GEMINI_API_KEY' : 'GOOGLE_KEY';
  return getBalanceConfig(config)?.enabled && usesOwnImageKey(agent, fields[name], env[name])
    ? undefined
    : usage;
}

export function usesOwnImageKey(agentKey: boolean, key?: string, configured?: string): boolean {
  return agentKey || (!!key && (configured === AuthType.USER_PROVIDED || key !== configured));
}

type Answer = NonNullable<ImageResultParams['response']> & {
  usage?: ImageUsage;
  size?: string;
  quality?: string;
};

export async function sendImageGeneration(
  request: Promise<Answer> & { withResponse?: () => Promise<{ data: Answer; response: Response }> },
): Promise<{ data: Answer; response?: Response }> {
  return request.withResponse ? request.withResponse() : { data: await request };
}

type ImageFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface ImageOrder extends Order {
  req: SaveBase64ImageParams['req'];
  own: boolean;
  endpoint?: string;
  apiKey: string;
  fetch: ImageFetch;
  signal?: AbortSignal;
  configurable?: { thread_id?: string; run_id?: string; requestBody?: { messageId?: string } };
  options: ImageResultParams;
  send: (
    signal?: AbortSignal,
    request?: ImageFetch,
  ) => Promise<{ data: Answer; headers?: Record<string, string>; response?: Response }>;
  save: (url: string, params: SaveBase64ImageParams) => Promise<TFile>;
  db: Pick<
    AllMethods,
    | 'reserveBalance'
    | 'renewBalanceReservation'
    | 'releaseBalanceReservation'
    | 'bulkInsertTransactions'
    | 'updateBalance'
  >;
  attach?: (artifact: object, context: object) => object;
  display: string;
  ids?: string[];
}

export async function runImageOrder(
  order: ImageOrder,
): Promise<string | [{ type: ContentTypes.TEXT; text: string }[], object]> {
  const { req, db, own, signal, model, options, configurable, ids } = order;
  const balance = own ? null : getBalanceConfig(req?.config);
  const billing = balance?.enabled;
  const user = req?.user?.id;
  const price = billing
    ? imagePrice(order, options.baseUrl, order.apiKey, req.config?.endpoints?.custom)
    : undefined;
  const estimate = price?.estimate() ?? 0;
  let reservation: HeldBalance | undefined;
  let reason = 'reservation';
  let pending = false;
  const controller = new AbortController();
  // Check each SDK attempt, including retries scheduled before the turn ended.
  const request: ImageFetch = async (input, init) => {
    if (signal?.aborted) controller.abort();
    controller.signal.throwIfAborted();
    try {
      const response = await order.fetch(input, init);
      // A retry can only resolve the order once its successful response is read.
      pending ||= response.ok;
      return response;
    } catch (error) {
      pending ||= !isDefiniteConnectFailure(error);
      if (init?.signal?.aborted) {
        reason = 'timeout';
        controller.abort();
      }
      throw error;
    }
  };

  const unpaid = (reason: string) =>
    logger.warn('[ImageTool] Image order was not charged', { model, user, reason, estimate });

  async function book(rows: ImageCost[]) {
    const total = rows.reduce((sum, row) => sum + row.credits, 0);
    if (!reservation || !(total > 0)) return;
    let extra: HeldBalance | undefined;
    let warning = '[ImageTool] Image cost exceeded reservation';
    try {
      let needed = total - reservation.credits;
      // Another order may spend some of the available credits before we can reserve them.
      while (needed > 0) {
        const result = await reserveCredits(user, needed, db, balance ?? undefined);
        extra = result.reservation;
        if (extra || result.balance >= needed) break;
        needed = result.balance;
      }
    } catch {
      warning = '[ImageTool] Failed to reserve additional image credits';
    }
    const charged = Math.min(total, reservation.credits + (extra?.credits ?? 0));
    const conversationId = configurable?.thread_id;
    const messageId = configurable?.run_id ?? configurable?.requestBody?.messageId;
    try {
      if ((estimate && total > estimate) || charged < total)
        logger.warn(warning, { model, user, estimate, total, charged });
      if (!charged) return;
      const scale = charged / total;
      const docs = rows.map(({ tokenType, amount, credits }) => {
        const tokenValue = -credits * scale;
        const doc = {
          user,
          model,
          context: 'image_generation',
          tokenType,
          rawAmount: -amount,
          tokenValue,
          rate: -tokenValue / amount,
          conversationId,
          messageId,
        };
        return { doc, tokenValue, balance };
      });
      await bulkWriteTransactions(
        { user, docs, hold: reservation.credits ? reservation.hold : extra?.hold },
        { insertMany: db.bulkInsertTransactions, updateBalance: db.updateBalance },
      );
    } catch (error) {
      logger.error('[ImageTool] Failed to record image charge', {
        ...getSafeErrorMetadata(error),
        model,
        user,
        conversationId,
        messageId,
        estimate,
        total,
        attempted: charged,
      });
    } finally {
      await extra?.release();
    }
  }

  try {
    if (billing && price && !price.free) {
      const result = await reserveCredits(user, estimate, db, balance);
      if (!result.reservation || result.balance <= 0) {
        const quality =
          estimate && ['medium', 'low'].find((tier) => price.estimate(tier) <= result.balance);
        return quality
          ? `Insufficient balance for this quality. Retry with quality "${quality}".`
          : 'Insufficient balance to generate an image.';
      }
      reservation = result.reservation;
    }
    reason = 'stopped before sending';
    if (billing) signal?.throwIfAborted();
    reason = 'provider';
    pending = options.tool === 'image_edit_oai';
    const {
      data: answer,
      headers,
      response,
    } = await order.send(billing ? controller.signal : signal, billing ? request : undefined);
    pending = false;
    if (!billing && !answer && options.tool === 'image_gen_oai')
      return 'Something went wrong when trying to generate the image. The OpenAI API may be unavailable';
    const gateway = Number(
      response?.headers.get('x-litellm-response-cost') ?? headers?.['x-litellm-response-cost'],
    );
    const parts = answer?.data?.slice(0, billing ? order.n : 1) ?? [];
    const content: { type: ContentTypes.IMAGE_URL; image_url: { url: string } }[] = [];
    const file_ids: string[] = [];
    const files: TFile[] = [];
    const artifact = { content, file_ids, ...(billing && { [storedImages]: files }) };
    const name = options.tool!;
    const source = getEditSource(
      order.attach?.(artifact, {
        toolName: name,
        setting: req?.config?.fileConfig?.imageGeneration,
      }),
    );
    reason = 'refused or invalid image';
    let failure: string = EMPTY_IMAGE_MESSAGE;
    for (const part of parts) {
      const image = await readImageResult({
        ...options,
        response: { data: [part] },
        signal: billing ? undefined : signal,
      });
      if (!image.ok) {
        failure = image.message;
        continue;
      }
      const file_id = randomUUID();
      if (billing) {
        let file: TFile | undefined;
        try {
          file = await order.save(image.url, {
            req,
            endpoint: order.endpoint,
            file_id,
            filename: name + '_img_' + randomUUID(),
            context: FileContext.image_generation,
            toolName: name,
            editedFrom: source?.file_id,
            parent: source?.image,
          });
        } catch {
          file = undefined;
        }
        if (!file?.file_id) {
          reason = 'storage';
          failure = imageSaveFailure();
          continue;
        }
        files.push(file);
      }
      content.push({ type: ContentTypes.IMAGE_URL, image_url: { url: image.url } });
      file_ids.push(file_id);
    }
    if (billing && price) {
      if (!files.length || files.length < parts.length) unpaid(reason);
      if (!price.priced && !(gateway > 0 && Number.isFinite(gateway)))
        warnOnce(`[ImageTool] No image price for ${model}. Images are uncharged.`, Infinity);
      if (files.length)
        await book(price.cost(answer, gateway, files.length, answer.data?.length ?? 0));
    }
    if (!content.length) return failure;
    let text =
      (files.length && files.length < parts.length ? imageSaveFailure(true) : order.display) +
      file_ids.map((id) => '\n\ngenerated_image_id: "' + id + '"').join('');
    if (ids) text += '\nreferenced_image_ids: ["' + ids.join('", "') + '"]';
    return [[{ type: ContentTypes.TEXT, text }], artifact];
  } catch (error) {
    if (billing) {
      if (options.tool === 'image_edit_oai' && isDefiniteConnectFailure(error)) pending = false;
      if (reason === 'provider' && error instanceof Error) {
        let code = 'code' in error ? error.code : undefined;
        if (isAxiosError(error) && error.response) {
          pending = false;
          code = error.response.data?.error?.code;
        }
        if (
          ['moderation_blocked', 'contentFilter', 'content_policy_violation'].includes(String(code))
        )
          reason = 'refused';
        if (getOutboundTimeout(error) || code === 'ETIMEDOUT' || code === 'ECONNABORTED')
          reason = 'timeout';
      }
      if (pending && signal?.aborted && estimate) {
        await book([{ tokenType: 'completion', amount: order.n, credits: estimate }]);
      } else unpaid(reason);
    }
    throw error;
  } finally {
    await reservation?.release();
  }
}
