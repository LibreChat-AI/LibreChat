import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { AuthType, ContentTypes, FileContext } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { HeldBalance } from '~/middleware/checkBalance';
import type { SaveBase64ImageParams } from '~/files/images';
import type { ImageUsage, Order } from './price';
import type { ImageResultParams } from './oai';
import { bulkWriteTransactions } from '~/agents/transactions';
import { readImageResult, EMPTY_IMAGE_MESSAGE } from './oai';
import { reserveCredits } from '~/middleware/checkBalance';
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

interface ImageOrder extends Order {
  req: SaveBase64ImageParams['req'];
  own: boolean;
  signal?: AbortSignal;
  configurable?: { thread_id?: string; run_id?: string; requestBody?: { messageId?: string } };
  options: ImageResultParams;
  send: (
    signal?: AbortSignal,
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
    ? imagePrice(order, options.baseUrl, req.config?.endpoints?.custom)
    : undefined;
  const estimate = price?.estimate() ?? 0;
  let reservation: HeldBalance | undefined;
  let reason = 'reservation';

  const unpaid = (reason: string) =>
    logger.warn('[ImageTool] Image order was not charged', { model, user, reason, estimate });
  try {
    if (billing && price && estimate) {
      const result = await reserveCredits(user, estimate, db, balance);
      if (!result.reservation) {
        return order.quality === 'auto' && result.balance >= price.estimate('medium')
          ? 'Insufficient balance for automatic quality. Retry with quality "medium".'
          : 'Insufficient balance to generate an image.';
      }
      reservation = result.reservation;
    }
    reason = 'stopped before sending';
    if (billing) signal?.throwIfAborted();
    reason = 'provider';
    const { data: answer, headers, response } = await order.send(billing ? undefined : signal);
    const gateway = Number(
      response?.headers.get('x-litellm-response-cost') ?? headers?.['x-litellm-response-cost'],
    );
    const parts = answer?.data?.slice(0, billing ? order.n : 1) ?? [];
    const content: { type: ContentTypes.IMAGE_URL; image_url: { url: string } }[] = [];
    const file_ids: string[] = [];
    const files: TFile[] = [];
    const artifact = { content, file_ids, [storedImages]: files };
    const name = options.tool!;
    const source = getEditSource(
      order.attach?.(artifact, {
        toolName: name,
        setting: req?.config?.fileConfig?.imageGeneration,
      }),
    );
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
        reason = 'storage';
        failure = imageSaveFailure();
        try {
          const file = await order.save(image.url, {
            req,
            file_id,
            filename: name + '_img_' + randomUUID(),
            context: FileContext.image_generation,
            toolName: name,
            editedFrom: source?.file_id,
            parent: source?.image,
          });
          if (!file?.file_id) continue;
          files.push(file);
        } catch {
          continue;
        }
      }
      content.push({ type: ContentTypes.IMAGE_URL, image_url: { url: image.url } });
      file_ids.push(file_id);
    }
    if (billing && price) {
      if (!files.length || files.length < parts.length)
        unpaid(reason === 'storage' ? reason : 'refused or invalid image');
      if (!price.priced && !(gateway > 0 && Number.isFinite(gateway)))
        warnOnce(`[ImageTool] No image price for ${model}. Images are uncharged.`, Infinity);
      if (files.length) {
        reason = 'booking';
        const rows = price.cost(answer, gateway, files.length, parts.length);
        const total = rows.reduce((sum, row) => sum + row.credits, 0);
        if (!reservation && total > 0) {
          reservation = (await reserveCredits(user, Math.ceil(total), db, balance)).reservation;
          if (!reservation) unpaid('insufficient balance for reported cost');
        }
        if (reservation && total > 0) {
          const scale = Math.min(1, reservation.credits / total);
          if (scale < 1)
            logger.warn('[ImageTool] Image cost exceeded reservation', {
              model,
              user,
              estimate,
              total,
            });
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
              conversationId: configurable?.thread_id,
              messageId: configurable?.run_id ?? configurable?.requestBody?.messageId,
            };
            return { doc, tokenValue, balance };
          });
          await bulkWriteTransactions(
            { user, docs, hold: reservation.hold },
            { insertMany: db.bulkInsertTransactions, updateBalance: db.updateBalance },
          );
        }
      }
    }
    if (!content.length) return failure;
    let text =
      (files.length && files.length < parts.length ? imageSaveFailure(true) : order.display) +
      file_ids.map((id) => '\n\ngenerated_image_id: "' + id + '"').join('');
    if (ids) text += '\nreferenced_image_ids: ["' + ids.join('", "') + '"]';
    return [[{ type: ContentTypes.TEXT, text }], artifact];
  } catch (error) {
    if (billing) {
      if (reason === 'provider' && error instanceof Error) {
        const code = 'code' in error ? error.code : undefined;
        if (code === 'contentFilter' || code === 'content_policy_violation') reason = 'refused';
        if (
          error.name === 'APIConnectionTimeoutError' ||
          code === 'ETIMEDOUT' ||
          code === 'ECONNABORTED'
        )
          reason = 'timeout';
      }
      unpaid(reason);
    }
    throw error;
  } finally {
    await reservation?.release();
  }
}
