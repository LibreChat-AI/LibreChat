import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { channelSnowflakeSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DiscordGatewayConfig } from '../config';
import type { Logger } from '../types';
import { WebhookHTTPServer } from '../http';
import { ingressReaders } from '../config';
import { boundedBody } from '../transport';
import { DiscordEdgeKeys } from './keys';

const route = /^\/discord\/([1-9]\d{0,19})\/interactions$/;
const label = z.string().min(1).max(80);
const linkButton = z.strictObject({
  type: z.literal(2),
  style: z.literal(5),
  label,
  url: z
    .string()
    .max(512)
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        !url.search &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
        url.pathname.endsWith('/channels/link') &&
        /^#discord\.[A-Za-z0-9_-]{43}$/.test(url.hash)
      );
    }),
});
const pinButton = z.strictObject({
  type: z.literal(2),
  style: z.literal(1),
  label,
  custom_id: z.string().regex(/^lc1:pin:[0-9a-z]{1,9}:[A-Za-z0-9_-]{43}$/),
});
const buttons = z.union([
  z.tuple([linkButton]),
  z.tuple([pinButton]),
  z.tuple([linkButton, pinButton]),
]);
const ack = z.union([
  z.strictObject({ type: z.literal(1) }),
  z.strictObject({
    type: z.literal(4),
    data: z.strictObject({
      content: z.string().min(1).max(2000),
      flags: z.literal(64),
      components: z.tuple([z.strictObject({ type: z.literal(1), components: buttons })]).optional(),
      allowed_mentions: z.strictObject({ parse: z.tuple([]) }),
    }),
  }),
  z.strictObject({
    type: z.literal(9),
    data: z.strictObject({
      custom_id: z.string().regex(/^lc1:pinm:[0-9a-z]{1,9}:[A-Za-z0-9_-]{43}$/),
      title: z.string().min(1).max(45),
      components: z.tuple([
        z.strictObject({
          type: z.literal(1),
          components: z.tuple([
            z.strictObject({
              type: z.literal(4),
              custom_id: z.literal('pin'),
              label: z.string().min(1).max(45),
              style: z.literal(1),
              min_length: z.literal(6),
              max_length: z.literal(6),
              required: z.literal(true),
            }),
          ]),
        }),
      ]),
    }),
  }),
  z.strictObject({
    type: z.literal(5),
    data: z.strictObject({ flags: z.union([z.literal(64), z.literal(0)]) }),
  }),
]);
export class DiscordGatewayApp {
  ready = false;
  private constructor(
    private readonly server: WebhookHTTPServer,
    readonly run: () => Promise<void>,
  ) {}
  static async start(
    config: DiscordGatewayConfig,
    log: Logger,
    signal: AbortSignal,
    request: typeof fetch = fetch,
    metrics?: { relayed: (status: number, seconds: number) => void },
  ): Promise<DiscordGatewayApp> {
    const base = config.LIBRECHAT_INTERNAL_URL.replace(/\/$/, '') + '/api/channels/discord/control';
    const headers = {
      Authorization: 'Bearer ' + config.DISCORD_SERVICE_TOKEN,
      'Content-Type': 'application/json',
    };
    const setup = await request(base + '/bootstrap', {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.API_CALL_TIMEOUT_MS)]),
    });
    if (!setup.ok) {
      await setup.body?.cancel();
      throw new Error('Discord signed gateway bootstrap refused');
    }
    const policy = discordChannelConfigSchema.shape.ingress.parse(
      JSON.parse((await boundedBody(setup, 4096)).toString()),
    );
    const keys = config.DISCORD_EDGE_VERIFY_KEY
      ? new DiscordEdgeKeys(config.DISCORD_EDGE_VERIFY_KEY, async () => {
          const result = await request(base + '/keys', {
            headers,
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(config.API_CALL_TIMEOUT_MS)]),
          });
          if (!result.ok) {
            await result.body?.cancel();
            throw new Error('Discord key sync unavailable');
          }
          return JSON.parse((await boundedBody(result, 600 * 1024)).toString());
        })
      : undefined;
    if (keys) await keys.sync().catch(() => log.warn('discord_edge_keys_unavailable'));
    const app: DiscordGatewayApp = new DiscordGatewayApp(
      new WebhookHTTPServer({
        log,
        ready: () => app.ready,
        match: (path) => (route.test(path) ? true : undefined),
        capacity: policy.ingressConcurrency,
        readers: ingressReaders(config),
        ingress: {
          maxBodyBytes: policy.maxBodyBytes,
          deadlineMs: policy.interactionTimeoutMs,
          signatureHeader: 'x-signature-ed25519',
          timestampHeader: 'x-signature-timestamp',
          failureEvent: 'discord_delivery_not_accepted',
        },
        dispatch: async (bytes, signed, _interactive, deadline, path) => {
          const id = route.exec(path)?.[1];
          const traceId = randomBytes(16).toString('hex');
          const traced = {
            ...headers,
            traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`,
          };
          const started = performance.now();
          const relayed = (status: number) => {
            const seconds = (performance.now() - started) / 1000;
            try {
              log.info('discord_ingress_relayed', {
                applicationId: id ?? '',
                status,
                latencyMs: Math.round(seconds * 1000),
                traceId,
              });
              metrics?.relayed(status, seconds);
            } catch {
              // Observation never alters the reply Discord receives.
            }
          };
          // Refusals before the relay are traced and counted like relayed answers.
          const refuse = (status: 400 | 401 | 413, error: string) => {
            relayed(status);
            return { status, body: { error } };
          };
          if (
            typeof signed.signature !== 'string' ||
            !/^[0-9a-f]{128}$/i.test(signed.signature) ||
            typeof signed.timestamp !== 'string' ||
            !/^\d{1,13}$/.test(signed.timestamp)
          )
            return refuse(401, 'invalid_signature');
          if (
            typeof signed.contentType !== 'string' ||
            signed.contentType.split(';')[0].trim().toLowerCase() !== 'application/json'
          )
            return refuse(400, 'invalid_payload');
          try {
            if (keys && id) {
              const action = await keys.inspect(
                id,
                bytes,
                signed.timestamp,
                signed.signature,
                Math.floor(policy.interactionTimeoutMs / 2),
              );
              if (action === 'ping') {
                relayed(200);
                return { status: 200, body: { type: 1 } };
              }
              if (action !== 'relay') return refuse(action, 'interaction_refused');
            }
            const response = await request(base + '/' + id + '/interaction', {
              method: 'POST',
              headers: keys?.ready ? { ...traced, 'X-Discord-Direct': '1' } : traced,
              redirect: 'error',
              signal: AbortSignal.any([signal, deadline]),
              body: JSON.stringify({
                body: bytes.toString('base64'),
                timestamp: signed.timestamp,
                signature: signed.signature,
              }),
            });
            if (!response.ok) {
              await response.body?.cancel();
              const status = [400, 401, 409, 413, 429].includes(response.status)
                ? response.status
                : 503;
              relayed(status);
              return { status, body: { error: 'interaction_refused' } };
            }
            const body = ack.parse(JSON.parse((await boundedBody(response, 8192)).toString()));
            const admitted = channelSnowflakeSchema.safeParse(
              response.headers.get('x-discord-admission'),
            );
            const onFinish = () => {
              if (body.type !== 5 || !admitted.success) return;
              void request(base + '/' + id + '/ack/' + admitted.data, {
                method: 'POST',
                headers: traced,
                redirect: 'error',
                signal: AbortSignal.any([signal, AbortSignal.timeout(config.API_CALL_TIMEOUT_MS)]),
              })
                .then(async (result) => {
                  await result.body?.cancel();
                  if (!result.ok) log.warn('discord_ack_marker_unavailable');
                })
                .catch(() => log.warn('discord_ack_marker_unavailable'));
            };
            relayed(200);
            return { status: 200, body, onFinish };
          } catch (error) {
            relayed(503);
            throw error;
          }
        },
      }),
      async () => {
        let inApi = setup.headers.get('x-discord-workers') === '1';
        const pollMs = Math.max(1000, policy.workerPollMs);
        let refreshMs = pollMs;
        let refreshAt = performance.now() + refreshMs;
        let refresh: Promise<void> | undefined;
        const readPlacement = async () => {
          try {
            const response = await request(base + '/bootstrap', {
              headers,
              redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(config.API_CALL_TIMEOUT_MS)]),
            });
            await response.body?.cancel();
            if (response.ok) {
              const next = response.headers.get('x-discord-workers') === '1';
              // Stable placement is control-plane configuration. Legacy work still polls at workerPollMs.
              refreshMs =
                next === inApi ? Math.min(Math.max(30_000, pollMs), refreshMs * 2) : pollMs;
              inApi = next;
            } else if (!signal.aborted) log.warn('discord_worker_policy_unavailable');
          } catch {
            if (!signal.aborted) log.warn('discord_worker_policy_unavailable');
          }
        };
        while (!signal.aborted) {
          try {
            if (performance.now() >= refreshAt && !refresh) {
              refresh = readPlacement().finally(() => {
                refresh = undefined;
                refreshAt = performance.now() + refreshMs;
              });
            }
            if (inApi && refresh) await refresh;
            if (inApi) {
              await delay(Math.max(0, refreshAt - performance.now()), undefined, { signal });
              continue;
            }
            const result = await request(base + '/work', {
              method: 'POST',
              headers,
              redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(config.API_CALL_TIMEOUT_MS)]),
            });
            if (result.ok) {
              const data = z
                .object({ worked: z.boolean() })
                .parse(JSON.parse((await boundedBody(result, 256)).toString()));
              if (data.worked) continue;
            } else {
              await result.body?.cancel();
              if (result.status !== 404) log.warn('discord_worker_unavailable');
            }
          } catch {
            if (!signal.aborted) log.warn('discord_worker_unavailable');
          }
          await delay(policy.workerPollMs, undefined, { signal }).catch(() => {});
        }
      },
    );
    return app;
  }
  http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return this.server.http(req, res);
  }
}
