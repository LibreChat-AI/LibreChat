import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import { verify, createHash, createPublicKey } from 'node:crypto';
import type { DiscordApplicationAuthority } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { DiscordIngressDecision, DiscordIngressReason } from './telemetry';
import type { DiscordSyncReply } from './component';
import type { DiscordAskInput } from './ask';
import { acceptsChannelServiceToken } from '../service';
import { parseDiscordAskOptions } from './ask';
import { discordTraceId } from './telemetry';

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
  /** The code a member typed into the linking modal; compared only by the worker. */
  pin?: string;
  commandId?: string;
  /** Discord username, kept only when it has the documented handle shape. */
  actorHandle?: string;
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
  member: z.object({
    user: z.object({ id: channelSnowflakeSchema, username: z.string().max(64).optional() }),
  }),
  data: z.object({
    id: channelSnowflakeSchema.optional(),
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
    components: z
      .array(
        z.object({
          components: z
            .array(z.object({ custom_id: z.string().max(100), value: z.string().max(64) }))
            .max(1),
        }),
      )
      .max(1)
      .optional(),
  }),
});
export const discordHandle: RegExp = /^[a-z0-9_.]{2,32}$/;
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
  /** Answers the code button at once with the linking modal, or with a private notice. */
  component?: (
    id: string | undefined,
    scope: { applicationId: string; guildId: string; channelId: string; actorId: string },
    now: number,
  ) => Promise<DiscordSyncReply>;
  observe?: (decision: DiscordIngressDecision) => void;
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
      const started = performance.now();
      const appId = channelSnowflakeSchema.safeParse(req.params.applicationId);
      const seen: Pick<DiscordIngressDecision, 'command' | 'correlationId' | 'path'> = {
        command: 'unknown',
        path: 'refused',
      };
      const report = (
        httpStatus: number,
        reason: DiscordIngressReason,
        outcome: DiscordIngressDecision['outcome'] = 'refused',
      ) => {
        try {
          deps.observe?.({
            ...seen,
            applicationId: appId.success ? appId.data : undefined,
            outcome,
            reason,
            httpStatus,
            latencyMs: performance.now() - started,
            traceId: discordTraceId(req.get('traceparent')),
          });
        } catch {
          // Observation never alters the response.
        }
      };
      const refuse = (status: number, reason: DiscordIngressReason) => {
        res.sendStatus(status);
        report(status, reason);
      };
      res.set('Cache-Control', 'no-store');
      if (!authorize(req.get('authorization'))) return refuse(401, 'unauthorized_gateway');
      try {
        const settings = await deps.policy();
        if (!settings) return refuse(404, 'disabled');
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
        if (!appId.success || !body.success) return refuse(401, 'malformed_request');
        const { signature, timestamp } = body.data;
        const now = deps.now?.() ?? Date.now();
        const raw = Buffer.from(body.data.body, 'base64');
        if (raw.length > settings.maxBodyBytes) return refuse(413, 'body_too_large');
        if (Math.abs(now - Number(timestamp) * 1000) > settings.signatureToleranceSeconds * 1000)
          return refuse(401, 'timestamp_skew');
        const security = await deps.security(appId.data);
        if (!security || !/^[a-f\d]{64}$/i.test(security.publicKey))
          return refuse(401, 'unknown_application');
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
        )
          return refuse(401, 'bad_signature');
        let decoded: unknown;
        try {
          decoded = JSON.parse(raw.toString('utf8'));
        } catch {
          return refuse(400, 'malformed_json');
        }
        const envelope = signed.safeParse(decoded);
        if (!envelope.success) return refuse(400, 'malformed_request');
        if (envelope.data.application_id !== appId.data) return refuse(400, 'application_mismatch');
        if (envelope.data.type === 1) {
          res.json({ type: 1 });
          seen.command = 'ping';
          seen.path = 'ping';
          return report(200, 'ok', 'accepted');
        }
        const event = interaction.safeParse(decoded);
        if (!event.success) return refuse(400, 'unsupported_interaction');
        const value = event.data;
        seen.correlationId = value.id;
        let command: DiscordInteraction['command'] | undefined;
        if (value.type === 2 && value.data.type === 1 && value.data.id) command = value.data.name;
        const scope = {
          applicationId: appId.data,
          guildId: value.guild_id,
          channelId: value.channel_id,
          actorId: value.member.user.id,
        };
        if (value.type === 3 && value.data.component_type === 2 && deps.component) {
          // Opening a modal is only possible as the immediate response and changes nothing.
          seen.command = 'confirm';
          seen.path = 'fast';
          res.json(await deps.component(value.data.custom_id, scope, now));
          return report(200, 'ok', 'accepted');
        }
        const field = value.data.components?.[0]?.components[0];
        if (value.type === 5 && field?.custom_id === 'pin' && value.data.custom_id)
          command = 'confirm';
        if (!command) return refuse(400, 'unsupported_interaction');
        seen.command = command;
        const ask = command === 'ask' ? parseDiscordAskOptions(value.data.options ?? []) : null;
        if (command === 'ask' && !ask) return refuse(400, 'invalid_options');
        seen.path = 'durable';
        const result = await deps.submit(
          {
            ...scope,
            eventId: value.id,
            token: value.token,
            command,
            ...(ask ? { ask, attachmentLimit: value.attachment_size_limit } : {}),
            ...(value.type === 2 ? { commandId: value.data.id } : {}),
            ...(command === 'confirm' && { reference: value.data.custom_id, pin: field?.value }),
            ...(discordHandle.test(value.member.user.username ?? '') && {
              actorHandle: value.member.user.username,
            }),
          },
          security,
          createHash('sha256').update(raw).digest('hex'),
          now + Math.floor(settings.interactionTimeoutMs * 0.6),
        );
        const state = typeof result === 'object' ? result.state : result;
        if (state !== 'accepted' && state !== 'duplicate') {
          const statuses = { capacity: 429, conflict: 409, unavailable: 503 } as const;
          return refuse(statuses[state], state);
        }
        if (state === 'accepted') res.set('X-Discord-Admission', value.id);
        res.json({ type: 5, data: { flags: typeof result === 'object' && ask?.public ? 0 : 64 } });
        report(200, 'ok', state);
      } catch {
        refuse(503, 'error');
      }
    },
  };
}
