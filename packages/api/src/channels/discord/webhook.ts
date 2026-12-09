import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { createDiscordWebhookPause } from '@librechat/data-schemas';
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
  retry_after: z.number().finite().nonnegative().optional(),
  global: z.boolean().optional(),
});
async function rateBody(response: Response): Promise<z.infer<typeof details>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const item = await reader.read();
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
  }): Promise<Outcome> => {
    const { expiresAt, token, applicationId, reply } = input;
    const start = now();
    const latest = expiresAt.getTime() - 1000;
    const retry = (at: number): Outcome =>
      at >= latest ? { state: 'discard' } : { state: 'retry', at: new Date(at) };
    if (
      start >= latest ||
      !channelSnowflakeSchema.safeParse(applicationId).success ||
      !/^[!-~]{1,2048}$/.test(token) ||
      token === '.' ||
      token === '..'
    )
      return { state: 'discard' };
    const pause = await deps.pause.read(new Date(start));
    if (pause) return retry(pause.getTime());
    const backoff = () => Math.min(30000, 1000 * 2 ** Math.min(input.attempts, 5));
    const deadline = Math.min(input.timeoutMs, latest - now());
    if (deadline < 1) return { state: 'discard' };
    const endpoint =
      'https://discord.com/api/v10/webhooks/' + applicationId + '/' + encodeURIComponent(token);
    let method: 'DELETE' | 'GET' | 'PATCH' = reply ? 'PATCH' : 'GET';
    if (input.revokePublic) method = 'DELETE';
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
      return retry(now() + backoff());
    }
    const limited = async (
      response: Response,
      route: Parameters<typeof deps.rate>[0],
    ): Promise<number> => {
      const body = await rateBody(response);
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
    if (response.status === 429) {
      return retry(await limited(response, `${method} @original`));
    }
    void response.body?.cancel().catch(() => {});
    if (
      response.status === 404 &&
      input.ackDeadline &&
      now() < input.ackDeadline.getTime() &&
      input.ackDeadline.getTime() < latest
    ) {
      return { state: 'retry', at: input.ackDeadline, consumedAckRetry: true };
    }
    if (input.revokePublic && response.status === 204) {
      // Only a confirmed delete permits a follow-up. Discord can otherwise treat
      // the first POST as a public edit even when it carries the ephemeral flag.
      const remaining = Math.min(input.timeoutMs, latest - now());
      if (remaining > 0) {
        try {
          const notice = await deps.fetch(endpoint, {
            method: 'POST',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(remaining),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: copy.accessChanged,
              flags: 64,
              allowed_mentions: { parse: [] },
            }),
          });
          if (notice.status === 429) await limited(notice, 'POST followup');
          else void notice.body?.cancel().catch(() => {});
        } catch {
          // A lost acknowledgement must not duplicate this best-effort notice.
        }
      }
      return { state: 'ok' };
    }
    if (response.status === 200) return { state: 'ok' };
    return response.status >= 500 ? retry(now() + backoff()) : { state: 'discard' };
  };
}
