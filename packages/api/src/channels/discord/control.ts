import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import { verify, createHash, createPublicKey } from 'node:crypto';
import type { DiscordApplicationAuthority } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { DiscordChannels, DiscordCommand, DiscordScope } from './normalize';
import type { DiscordIngressDecision, DiscordIngressReason } from './telemetry';
import type { DiscordErrorMetadata } from './diagnostics';
import type { DiscordPrivateReply } from './webhook';
import type { DiscordSyncReply } from './component';
import { acceptsChannelServiceToken } from '../service';
import { discordTraceId } from './telemetry';
import { diagnose } from './diagnostics';

type DiscordIngressPolicy = DiscordChannelConfig['ingress'];
/** An admitted command with the reply token the gateway relayed beside it. */
export interface DiscordInteraction extends DiscordCommand {
  token: string;
}
export type DiscordAdmission =
  | 'accepted'
  | 'duplicate'
  | 'capacity'
  | 'rate_limited'
  | 'conflict'
  | 'unavailable'
  | { state: 'accepted' | 'duplicate'; publicReply: true }
  | { state: 'direct'; reply: DiscordPrivateReply };

const signed = z.object({
  application_id: channelSnowflakeSchema,
  type: z.number().int(),
});
const publicKeyPrefix = Buffer.from('302a300506032b6570032100', 'hex');

/** Verify the raw Discord message before parsing or trusting any interaction fields. */
export function createDiscordControl(deps: {
  serviceToken: () => string | undefined;
  slackToken: () => string | undefined;
  policy: () => Promise<(DiscordIngressPolicy & { workerPlane?: boolean }) | null>;
  security: (applicationId: string) => Promise<DiscordApplicationAuthority | null>;
  submit: (
    value: DiscordInteraction,
    security: DiscordApplicationAuthority,
    bodyHash: string,
    publicCheckDeadline: number,
    direct?: boolean,
  ) => Promise<DiscordAdmission>;
  flushed: (
    applicationId: string,
    eventId: string,
    security: DiscordApplicationAuthority,
  ) => Promise<void>;
  manifest?: () => Promise<{ payload: string; signature: string }>;
  /** `edge.unknownCacheMs` and `edge.unknownCacheSize`, read only on a miss. */
  unknown?: () => Promise<{ unknownCacheMs: number; unknownCacheSize: number }>;
  now?: () => number;
  /** Answers the code button at once with the linking modal, or with a private notice. */
  component?: (
    id: string | undefined,
    scope: DiscordScope,
    now: number,
  ) => Promise<DiscordSyncReply>;
  /** The provider's normalizer, called only after the service token, signature and application pass. */
  channels: Pick<DiscordChannels, 'normalize'>;
  observe?: (decision: DiscordIngressDecision) => void;
  /** Records why a request was answered 503; never request content. */
  logError?: (metadata: DiscordErrorMetadata) => void;
}): {
  manifest: RequestHandler;
  bootstrap: RequestHandler;
  interaction: RequestHandler;
  flushed: RequestHandler;
} {
  // Unknown ids answer from memory briefly, so unverified relays cannot each cost primary reads;
  // concurrent deliveries for one id share a single read.
  const unknown = new Map<string, number>();
  const inflight = new Map<string, Promise<DiscordApplicationAuthority | null>>();
  const lookup = (id: string): Promise<DiscordApplicationAuthority | null> => {
    const until = unknown.get(id);
    if (until !== undefined && until > performance.now()) return Promise.resolve(null);
    let read = inflight.get(id);
    if (!read) {
      read = miss(id).finally(() => inflight.delete(id));
      inflight.set(id, read);
    }
    return read;
  };
  const miss = async (id: string): Promise<DiscordApplicationAuthority | null> => {
    const found = await deps.security(id);
    if (found) unknown.delete(id);
    else {
      const limits = (await deps.unknown?.().catch(() => undefined)) ?? {
        unknownCacheMs: 2000,
        unknownCacheSize: 1024,
      };
      if (unknown.size >= limits.unknownCacheSize) unknown.clear();
      if (limits.unknownCacheMs > 0) unknown.set(id, performance.now() + limits.unknownCacheMs);
    }
    return found;
  };
  const authorize: (header: string | undefined) => boolean = (header) => {
    const expected = deps.serviceToken();
    return (
      acceptsChannelServiceToken(header, expected) &&
      !acceptsChannelServiceToken(header, deps.slackToken())
    );
  };
  return {
    manifest: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!authorize(req.get('authorization'))) return void res.sendStatus(401);
      if (!deps.manifest) return void res.sendStatus(404);
      try {
        res.json(await deps.manifest());
      } catch (error) {
        deps.logError?.(diagnose(error));
        res.sendStatus(503);
      }
    },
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
      } catch (error) {
        deps.logError?.(diagnose(error));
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
        const { workerPlane, ...ingress } = policy;
        if (workerPlane) res.set('X-Discord-Workers', '1');
        res.json(ingress);
      } catch (error) {
        deps.logError?.(diagnose(error));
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
        const security = await lookup(appId.data);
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
        const token = z
          .string()
          .min(1)
          .max(2048)
          .safeParse((decoded as { token?: unknown }).token);
        if (!token.success) return refuse(400, 'unsupported_interaction');
        const { token: _token, ...payload } = decoded as Record<string, unknown>;
        const normalized = deps.channels.normalize(payload, appId.data);
        seen.correlationId =
          normalized.kind === 'command' ? normalized.value.eventId : normalized.eventId;
        if (normalized.kind === 'refused') {
          if (normalized.command) seen.command = normalized.command;
          return refuse(400, normalized.reason);
        }
        if (normalized.kind === 'component') {
          if (!deps.component) return refuse(400, 'unsupported_interaction');
          // Opening a modal is only possible as the immediate response and changes nothing.
          seen.command = 'confirm';
          seen.path = 'fast';
          res.json(await deps.component(normalized.id, normalized.scope, now));
          return report(200, 'ok', 'accepted');
        }
        const { value } = normalized;
        seen.command = value.command;
        seen.path = 'durable';
        const result = await deps.submit(
          { ...value, token: token.data },
          security,
          createHash('sha256').update(raw).digest('hex'),
          now + Math.floor(settings.interactionTimeoutMs * 0.6),
          req.get('X-Discord-Direct') === '1',
        );
        if (typeof result === 'object' && result.state === 'direct') {
          seen.path = 'fast';
          const { content, components } = result.reply;
          res.json({
            type: 4,
            data: {
              content,
              ...(components && { components }),
              flags: 64,
              allowed_mentions: { parse: [] },
            },
          });
          return report(200, 'ok', 'accepted');
        }
        const state = typeof result === 'object' ? result.state : result;
        if (state !== 'accepted' && state !== 'duplicate') {
          const statuses = {
            rate_limited: 429,
            capacity: 429,
            conflict: 409,
            unavailable: 503,
          } as const;
          return refuse(statuses[state], state);
        }
        if (state === 'accepted') res.set('X-Discord-Admission', value.eventId);
        res.json({
          type: 5,
          data: { flags: typeof result === 'object' && value.ask?.public ? 0 : 64 },
        });
        report(200, 'ok', state);
      } catch (error) {
        deps.logError?.(diagnose(error));
        refuse(503, 'error');
      }
    },
  };
}
