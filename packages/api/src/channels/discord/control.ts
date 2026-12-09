import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import { verify, createHash, createPublicKey } from 'node:crypto';
import type { DiscordApplicationAuthority } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { DiscordChannels, DiscordCommand } from './normalize';
import { acceptsChannelServiceToken } from '../service';

type DiscordIngressPolicy = DiscordChannelConfig['ingress'];
/** An admitted command with the reply token the gateway relayed beside it. */
export interface DiscordInteraction extends DiscordCommand {
  token: string;
}
export type DiscordAdmission =
  | 'accepted'
  | 'duplicate'
  | 'capacity'
  | 'conflict'
  | 'unavailable'
  | { state: 'accepted' | 'duplicate'; publicReply: true };

const signed = z.object({
  application_id: channelSnowflakeSchema,
  type: z.number().int(),
});
const publicKeyPrefix = Buffer.from('302a300506032b6570032100', 'hex');

/** Verify the raw Discord message before parsing or trusting any interaction fields. */
export function createDiscordControl(deps: {
  serviceToken: () => string | undefined;
  slackToken: () => string | undefined;
  policy: () => Promise<DiscordIngressPolicy | null>;
  security: (applicationId: string) => Promise<DiscordApplicationAuthority | null>;
  submit: (
    value: DiscordInteraction,
    security: DiscordApplicationAuthority,
    bodyHash: string,
    publicCheckDeadline: number,
  ) => Promise<DiscordAdmission>;
  flushed: (
    applicationId: string,
    eventId: string,
    security: DiscordApplicationAuthority,
  ) => Promise<void>;
  now?: () => number;
  /** The provider's normalizer, called only after the service token, signature and application pass. */
  channels: Pick<DiscordChannels, 'normalize'>;
}): { bootstrap: RequestHandler; interaction: RequestHandler; flushed: RequestHandler } {
  const authorize: (header: string | undefined) => boolean = (header) => {
    const expected = deps.serviceToken();
    return (
      acceptsChannelServiceToken(header, expected) &&
      !acceptsChannelServiceToken(header, deps.slackToken())
    );
  };
  return {
    flushed: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!authorize(req.get('authorization'))) return void res.sendStatus(401);
      const application = channelSnowflakeSchema.safeParse(req.params.applicationId);
      const event = channelSnowflakeSchema.safeParse(req.params.eventId);
      if (!application.success || !event.success) return void res.sendStatus(400);
      try {
        if (!(await deps.policy())) return void res.sendStatus(404);
        const security = await deps.security(application.data);
        if (!security) return void res.sendStatus(404);
        await deps.flushed(application.data, event.data, security);
        res.sendStatus(204);
      } catch {
        res.sendStatus(503);
      }
    },
    bootstrap: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!authorize(req.get('authorization'))) {
        res.sendStatus(401);
        return;
      }
      try {
        const policy = await deps.policy();
        if (!policy) {
          res.sendStatus(404);
          return;
        }
        res.json(policy);
      } catch {
        res.sendStatus(503);
      }
    },
    interaction: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!authorize(req.get('authorization'))) {
        res.sendStatus(401);
        return;
      }
      try {
        const settings = await deps.policy();
        if (!settings) {
          res.sendStatus(404);
          return;
        }
        const appId = channelSnowflakeSchema.safeParse(req.params.applicationId);
        const body = z
          .strictObject({
            signature: z.string().regex(/^[a-f0-9]{128}$/i),
            timestamp: z.string().regex(/^\d{1,13}$/),
            body: z
              .string()
              .min(4)
              .max(4 * Math.ceil(settings.maxBodyBytes / 3))
              .base64(),
          })
          .safeParse(req.body);
        if (!appId.success || !body.success) {
          res.sendStatus(401);
          return;
        }
        const { signature, timestamp } = body.data;
        const now = deps.now?.() ?? Date.now();
        const raw = Buffer.from(body.data.body, 'base64');
        if (raw.length > settings.maxBodyBytes) {
          res.sendStatus(413);
          return;
        }
        if (Math.abs(now - Number(timestamp) * 1000) > settings.signatureToleranceSeconds * 1000) {
          res.sendStatus(401);
          return;
        }
        const security = await deps.security(appId.data);
        if (!security || !/^[a-f\d]{64}$/i.test(security.publicKey)) {
          res.sendStatus(401);
          return;
        }
        const key = createPublicKey({
          key: Buffer.concat([publicKeyPrefix, Buffer.from(security.publicKey, 'hex')]),
          format: 'der',
          type: 'spki',
        });
        if (
          !verify(
            null,
            Buffer.concat([Buffer.from(timestamp), raw]),
            key,
            Buffer.from(signature, 'hex'),
          )
        ) {
          res.sendStatus(401);
          return;
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(raw.toString('utf8'));
        } catch {
          res.sendStatus(400);
          return;
        }
        const envelope = signed.safeParse(decoded);
        if (!envelope.success || envelope.data.application_id !== appId.data) {
          res.sendStatus(400);
          return;
        }
        if (envelope.data.type === 1) {
          res.json({ type: 1 });
          return;
        }
        const token = z
          .string()
          .min(1)
          .max(2048)
          .safeParse((decoded as { token?: unknown }).token);
        if (!token.success) {
          res.sendStatus(400);
          return;
        }
        const { token: _token, ...payload } = decoded as Record<string, unknown>;
        const normalized = deps.channels.normalize(payload, appId.data);
        if (normalized.kind === 'refused') {
          res.sendStatus(400);
          return;
        }
        const { value } = normalized;
        const result = await deps.submit(
          { ...value, token: token.data },
          security,
          createHash('sha256').update(raw).digest('hex'),
          now + Math.floor(settings.interactionTimeoutMs * 0.6),
        );
        const state = typeof result === 'object' ? result.state : result;
        if (state !== 'accepted' && state !== 'duplicate') {
          const statuses = { capacity: 429, conflict: 409, unavailable: 503 } as const;
          res.sendStatus(statuses[state]);
          return;
        }
        if (state === 'accepted') res.set('X-Discord-Admission', value.eventId);
        res.json({
          type: 5,
          data: { flags: typeof result === 'object' && value.ask?.public ? 0 : 64 },
        });
      } catch {
        res.sendStatus(503);
      }
    },
  };
}
