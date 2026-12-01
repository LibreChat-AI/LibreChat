import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { createDiscordEffectStorage, DiscordEffectClaim } from '@librechat/data-schemas';
import type { DiscordPrivateReply, createDiscordWebhookClient } from './webhook';
import type { AdmittedInteraction } from './commands';

const captured: z.ZodType<AdmittedInteraction> = z.object({
  applicationId: channelSnowflakeSchema,
  eventId: channelSnowflakeSchema,
  guildId: channelSnowflakeSchema,
  channelId: channelSnowflakeSchema,
  actorId: channelSnowflakeSchema,
  token: z.string().min(1).max(2048),
  command: z.enum(['link', 'status', 'confirm']),
  commandId: channelSnowflakeSchema.optional(),
  reference: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  installationId: z.uuid(),
  installationRevision: z.uuid(),
  applicationRevision: z.uuid(),
  bindingRevision: z.uuid().nullable(),
  registrationGeneration: z.uuid().nullable(),
});
const reply: z.ZodType<DiscordPrivateReply> = z.object({
  content: z.string().min(1).max(2000),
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
              url: z.string().max(2048).optional(),
              custom_id: z.string().max(100).optional(),
            }),
          )
          .max(1),
      }),
    )
    .max(1)
    .optional(),
});
export function createDiscordCommandWorker(deps: {
  effects: ReturnType<typeof createDiscordEffectStorage>;
  webhook: ReturnType<typeof createDiscordWebhookClient>;
  execute: (event: AdmittedInteraction, fence: DiscordEffectClaim) => Promise<DiscordPrivateReply>;
  encrypt: (value: string) => Promise<string>;
  decrypt: (value: string) => Promise<string>;
  scoped: <T>(tenantId: string | undefined, work: () => Promise<T>) => Promise<T>;
  timeoutMs: () => Promise<number>;
  dropped: () => void;
  now?: () => number;
}) {
  let cursor: string | undefined;
  const now = deps.now ?? Date.now;
  return async (): Promise<boolean> => {
    const next =
      (await deps.effects.discover(cursor)) ?? (cursor && (await deps.effects.discover()));
    if (!next) {
      cursor = undefined;
      return false;
    }
    cursor = next.applicationId;
    return deps.scoped(next.tenantId, async () => {
      const job = await deps.effects.claim(next.applicationId);
      if (!job) return false;
      const discard = async () => {
        if (await deps.effects.discard(job)) deps.dropped();
      };
      let event: AdmittedInteraction;
      let prepared: DiscordPrivateReply | undefined;
      try {
        event = captured.parse(JSON.parse(await deps.decrypt(job.encryptedPayload)));
        if (job.stage === 'reply')
          prepared = reply.parse(JSON.parse(await deps.decrypt(job.encryptedReply ?? '')));
      } catch {
        await discard();
        return true;
      }
      if (event.eventId !== job.eventId || event.applicationId !== job.applicationId) {
        await discard();
        return true;
      }
      try {
        if (prepared || event.command === 'confirm') {
          const outcome = await deps.webhook({
            applicationId: job.applicationId,
            token: event.token,
            expiresAt: job.expiresAt,
            attempts: job.attempts,
            timeoutMs: await deps.timeoutMs(),
            reply: prepared,
          });
          if (outcome.state === 'discard') {
            await discard();
            return true;
          }
          if (outcome.state === 'retry') {
            await deps.effects.defer(job, outcome.at);
            return true;
          }
          if (prepared) {
            await deps.effects.finish(job);
            return true;
          }
        }
        const value = await deps.execute(event, job);
        await deps.effects.prepare(job, await deps.encrypt(JSON.stringify(reply.parse(value))));
      } catch {
        const at = now() + Math.min(30000, 1000 * 2 ** Math.min(job.attempts, 5));
        if (at >= job.expiresAt.getTime() - 1000) await discard();
        else await deps.effects.defer(job, new Date(at));
      }
      return true;
    });
  };
}
