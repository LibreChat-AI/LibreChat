import { z } from 'zod';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DiscordGatewayConfig } from '../config';
import type { Logger } from '../types';
import { WebhookHTTPServer } from '../http';
import { boundedBody } from '../transport';

const route = /^\/discord\/([1-9]\d{0,19})\/interactions$/;
const ack = z.union([
  z.strictObject({ type: z.literal(1) }),
  z.strictObject({ type: z.literal(5), data: z.strictObject({ flags: z.literal(64) }) }),
]);
export class DiscordGatewayApp {
  ready = false;
  private constructor(private readonly server: WebhookHTTPServer) {}
  static async start(
    config: DiscordGatewayConfig,
    log: Logger,
    signal: AbortSignal,
    request: typeof fetch = fetch,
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
    const app: DiscordGatewayApp = new DiscordGatewayApp(
      new WebhookHTTPServer({
        log,
        ready: () => app.ready,
        match: (path) => (route.test(path) ? true : undefined),
        capacity: policy.ingressConcurrency,
        ingress: {
          maxBodyBytes: policy.maxBodyBytes,
          deadlineMs: policy.interactionTimeoutMs,
          signatureHeader: 'x-signature-ed25519',
          timestampHeader: 'x-signature-timestamp',
          failureEvent: 'discord_delivery_not_accepted',
        },
        dispatch: async (bytes, signed, _interactive, deadline, path) => {
          if (
            typeof signed.signature !== 'string' ||
            !/^[0-9a-f]{128}$/i.test(signed.signature) ||
            typeof signed.timestamp !== 'string' ||
            !/^\d{1,13}$/.test(signed.timestamp)
          )
            return { status: 401, body: { error: 'invalid_signature' } };
          if (
            typeof signed.contentType !== 'string' ||
            signed.contentType.split(';')[0].trim().toLowerCase() !== 'application/json'
          )
            return { status: 400, body: { error: 'invalid_payload' } };
          const id = route.exec(path)?.[1];
          const response = await request(base + '/' + id + '/interaction', {
            method: 'POST',
            headers,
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
            return {
              status: [400, 401, 409, 413, 429].includes(response.status) ? response.status : 503,
              body: { error: 'interaction_refused' },
            };
          }
          return {
            status: 200,
            body: ack.parse(JSON.parse((await boundedBody(response, 1024)).toString())),
          };
        },
      }),
    );
    return app;
  }
  http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return this.server.http(req, res);
  }
}
