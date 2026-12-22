import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { createDiscordWebhookPause } from '@librechat/data-schemas';
import type { DiscordDeliveryCall, DiscordDeliveryReason } from './telemetry';
import { detachOnAbort } from '~/utils/promises';
import copy from './locales/en.json';

type Outcome = { state: 'ok' | 'discard' } | { state: 'retry'; at: Date; consumedAckRetry?: true };
export interface DiscordPrivateReply {
  content: string;
  attachment?: string;
  components?: Array<{
    type: 1;
    components: Array<{ type: 2; style: 1 | 5; label: string; url?: string; custom_id?: string }>;
  }>;
}
export const discordPrivateReply: z.ZodType<DiscordPrivateReply> = z.object({
  content: z.string().min(1).max(2000),
  attachment: z.string().optional(),
  components: z
    .array(
      z.object({
        type: z.literal(1),
        components: z
          .array(
            z.object({
              type: z.literal(2),
              style: z.union([z.literal(1), z.literal(5)]),
              label: z.string().max(80),
              url: z.string().max(512).optional(),
              custom_id: z.string().max(100).optional(),
            }),
          )
          .max(2),
      }),
    )
    .max(1)
    .optional(),
});
function responseBody({
  attachment,
  ...reply
}: DiscordPrivateReply): Pick<RequestInit, 'headers' | 'body'> {
  const payload = { ...reply, allowed_mentions: { parse: [], users: [], roles: [] } };
  if (attachment === undefined) {
    return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
  }
  const form = new FormData();
  form.set(
    'payload_json',
    JSON.stringify({ ...payload, attachments: [{ id: 0, filename: 'answer.md' }] }),
  );
  form.set(
    'files[0]',
    new Blob([attachment], { type: 'text/markdown;charset=utf-8' }),
    'answer.md',
  );
  return { body: form };
}

const original = '/messages/@original';
const maxLifetime = 15 * 60_000;
const details = z.object({
  code: z.number().int().optional(),
  retry_after: z.number().finite().nonnegative().optional(),
  global: z.boolean().optional(),
});
const suppressed = new WeakSet<Response>();
export function suppressDiscordRequest(response: Response): Response {
  suppressed.add(response);
  return response;
}
export async function discordRateBody(
  response: Response,
  signal?: AbortSignal,
): Promise<{ code?: number; retry_after?: number; global?: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const item = await detachOnAbort(reader.read(), signal);
      if (item.done) break;
      length += item.value.byteLength;
      if (length > 4096) return {};
      bytes.push(item.value);
    }
    const value = details.safeParse(JSON.parse(Buffer.concat(bytes).toString()));
    return value.success ? value.data : {};
  } catch {
    return {};
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only the templated route and normalized scope may reach a rate-limit log. */
export function createDiscordWebhookClient(deps: {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  pause: ReturnType<typeof createDiscordWebhookPause>;
  rate: (
    route: 'GET @original' | 'PATCH @original' | 'DELETE @original' | 'POST followup',
    scope: 'global' | 'shared' | 'user' | 'interaction',
  ) => void;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return async (input: {
    applicationId: string;
    token: string;
    expiresAt: Date;
    attempts: number;
    timeoutMs: number;
    reply?: DiscordPrivateReply;
    revokePublic?: boolean;
    ackDeadline?: Date;
    /** Receives one bounded record per Discord call made, or per call skipped. */
    report?: (call: DiscordDeliveryCall) => void;
  }): Promise<Outcome> => {
    const { expiresAt, token, applicationId, reply } = input;
    const start = now();
    const latest = expiresAt.getTime() - 1000;
    let method: 'DELETE' | 'GET' | 'PATCH' = reply ? 'PATCH' : 'GET';
    if (input.revokePublic) method = 'DELETE';
    const route = `${method} @original` as const;
    // Discord does not count a shared-scope 429 toward the invalid request limit.
    const shared = (response?: Response) =>
      response?.status === 429 && response.headers.get('x-ratelimit-scope') === 'shared';
    const done = (
      outcome: Outcome,
      reason: DiscordDeliveryReason,
      httpStatus = 0,
      exempt = false,
    ): Outcome => {
      input.report?.({
        route,
        httpStatus,
        outcome: outcome.state,
        reason,
        ...(exempt && { exempt }),
      });
      return outcome;
    };
    const retry = (at: number): Outcome =>
      at >= latest ? { state: 'discard' } : { state: 'retry', at: new Date(at) };
    if (start >= latest) return done({ state: 'discard' }, 'expired');
    if (
      !channelSnowflakeSchema.safeParse(applicationId).success ||
      !/^[!-~]{1,2048}$/.test(token) ||
      token === '.' ||
      token === '..'
    )
      return done({ state: 'discard' }, 'client_error');
    const pause = await deps.pause.read(new Date(start));
    if (pause) return done(retry(pause.getTime()), 'paused');
    const backoff = () => Math.min(30000, 1000 * 2 ** Math.min(input.attempts, 5));
    const deadline = Math.min(input.timeoutMs, latest - now());
    if (deadline < 1) return done({ state: 'discard' }, 'expired');
    const endpoint =
      'https://discord.com/api/v10/webhooks/' + applicationId + '/' + encodeURIComponent(token);
    let response: Response;
    try {
      response = await deps.fetch(endpoint + original, {
        method,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(deadline),
        ...(method === 'PATCH' && reply ? responseBody(reply) : {}),
      });
    } catch {
      return done(retry(now() + backoff()), 'network');
    }
    const { status } = response;
    const limited = async (
      response: Response,
      route: Parameters<typeof deps.rate>[0],
    ): Promise<number> => {
      const body = await discordRateBody(response);
      const raw = response.headers.get('x-ratelimit-scope');
      const local = raw === 'shared' || raw === 'user' ? raw : 'interaction';
      const global =
        body.global ||
        raw === 'global' ||
        response.headers.get('x-ratelimit-global') === 'true' ||
        (!raw && response.headers.get('content-type')?.startsWith('text/html'));
      const scope = global ? 'global' : local;
      const header = Number(response.headers.get('retry-after'));
      const delay = Math.max(
        Number.isFinite(header) ? header * 1000 : 0,
        (body.retry_after ?? 0) * 1000,
        backoff(),
      );
      const at = now() + Math.ceil(delay);
      deps.rate(route, scope);
      if (scope === 'global') await deps.pause.extend(new Date(Math.min(at, now() + maxLifetime)));
      return at;
    };
    if (suppressed.has(response)) {
      const after = Number(response.headers.get('retry-after'));
      void response.body?.cancel().catch(() => {});
      return done(
        status === 429 ? retry(now() + Math.ceil(after * 1000)) : { state: 'discard' },
        'paused',
      );
    }
    if (status === 429) {
      const exempt = shared(response);
      return done(retry(await limited(response, route)), 'rate_limited', status, exempt);
    }
    void response.body?.cancel().catch(() => {});
    if (
      status === 404 &&
      input.ackDeadline &&
      now() < input.ackDeadline.getTime() &&
      input.ackDeadline.getTime() < latest
    ) {
      return done(
        { state: 'retry', at: input.ackDeadline, consumedAckRetry: true },
        'ack_missing',
        status,
      );
    }
    if (input.revokePublic && status === 204) {
      done({ state: 'ok' }, 'revoked_public', status);
      // Only a confirmed delete permits a follow-up. Discord can otherwise treat
      // the first POST as a public edit even when it carries the ephemeral flag.
      const remaining = Math.min(input.timeoutMs, latest - now());
      if (remaining > 0) {
        let notice: Response | undefined;
        try {
          notice = await deps.fetch(endpoint, {
            method: 'POST',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(remaining),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              /** A reply that offers the member a way on says so; any other withdrawal is access. */
              ...(reply?.components
                ? { content: reply.content, components: reply.components }
                : { content: copy.accessChanged }),
              flags: 64,
              allowed_mentions: { parse: [] },
            }),
          });
        } catch {
          // A lost acknowledgement must not duplicate this best-effort notice.
        }
        const skipped = notice ? suppressed.has(notice) : false;
        const code = skipped ? 0 : (notice?.status ?? 0);
        const sent = code >= 200 && code < 300;
        let reason: DiscordDeliveryReason = code >= 500 ? 'server_error' : 'client_error';
        if (code === 429) reason = 'rate_limited';
        if (!notice) reason = 'network';
        if (skipped) reason = 'paused';
        input.report?.({
          route: 'POST followup',
          httpStatus: code,
          outcome: sent ? 'ok' : 'discard',
          reason: sent ? 'delivered' : reason,
          ...(shared(notice) && { exempt: true }),
        });
        try {
          if (notice?.status === 429 && !skipped) await limited(notice, 'POST followup');
          else void notice?.body?.cancel().catch(() => {});
        } catch {
          // The notice is best effort; its rate limit must not fail the revocation.
        }
      }
      return { state: 'ok' };
    }
    if (status === 200)
      return done({ state: 'ok' }, method === 'GET' ? 'ack_verified' : 'delivered', status);
    if (status >= 500) return done(retry(now() + backoff()), 'server_error', status);
    return done({ state: 'discard' }, 'client_error', status);
  };
}
