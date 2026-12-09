import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import { verify, createHash, createPublicKey } from 'node:crypto';
import type { DiscordApplicationAuthority } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { DiscordAskInput } from './ask';
import { acceptsChannelServiceToken } from '../service';
import { parseDiscordAskOptions } from './ask';

type DiscordIngressPolicy = DiscordChannelConfig['ingress'];
export interface DiscordInteraction {
  applicationId: string;
  eventId: string;
  guildId: string;
  channelId: string;
  actorId: string;
  token: string;
  command: 'link' | 'status' | 'confirm' | 'ask';
  ask?: DiscordAskInput;
  attachmentLimit?: number;
  reference?: string;
  commandId?: string;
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
const interaction = signed.extend({
  id: channelSnowflakeSchema,
  attachment_size_limit: z.number().int().nonnegative().optional(),
  guild_id: channelSnowflakeSchema,
  channel_id: channelSnowflakeSchema,
  token: z.string().min(1).max(2048),
  member: z.object({ user: z.object({ id: channelSnowflakeSchema }) }),
  data: z.object({
    id: z.union([channelSnowflakeSchema, z.number().int().nonnegative()]).optional(),
    type: z.number().optional(),
    name: z.enum(['link', 'status', 'ask']).optional(),
    options: z
      .array(
        z.object({
          name: z.string(),
          type: z.number().int(),
          value: z.union([z.string(), z.boolean()]),
        }),
      )
      .max(2)
      .optional(),
    component_type: z.number().optional(),
    custom_id: z.string().max(100).optional(),
  }),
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
        const event = interaction.safeParse(decoded);
        if (!event.success) {
          res.sendStatus(400);
          return;
        }
        const value = event.data;
        let command: DiscordInteraction['command'] | undefined;
        const commandId =
          value.type === 2 && typeof value.data.id === 'string' ? value.data.id : undefined;
        if (value.data.type === 1 && commandId) command = value.data.name;
        if (
          value.type === 3 &&
          value.data.component_type === 2 &&
          /^[A-Za-z0-9_-]{43}$/.test(value.data.custom_id ?? '')
        )
          command = 'confirm';
        if (!command) {
          res.sendStatus(400);
          return;
        }
        const ask = command === 'ask' ? parseDiscordAskOptions(value.data.options ?? []) : null;
        if (command === 'ask' && !ask) return void res.sendStatus(400);
        const result = await deps.submit(
          {
            applicationId: appId.data,
            eventId: value.id,
            guildId: value.guild_id,
            channelId: value.channel_id,
            actorId: value.member.user.id,
            token: value.token,
            command,
            ...(ask ? { ask, attachmentLimit: value.attachment_size_limit } : {}),
            ...(commandId ? { commandId } : {}),
            ...(command === 'confirm' ? { reference: value.data.custom_id } : {}),
          },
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
        if (state === 'accepted') res.set('X-Discord-Admission', value.id);
        res.json({ type: 5, data: { flags: typeof result === 'object' && ask?.public ? 0 : 64 } });
      } catch {
        res.sendStatus(503);
      }
    },
  };
}
