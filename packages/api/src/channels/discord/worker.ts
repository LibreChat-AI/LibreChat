import { z } from 'zod';
import { BACKGROUND_SIGN_IN_PATH, channelSnowflakeSchema } from 'librechat-data-provider';
import type { createDiscordEffectStorage, DiscordEffectClaim } from '@librechat/data-schemas';
import type { DiscordPrivateReply, createDiscordWebhookClient } from './webhook';
import type { DiscordWorkerDecision, DiscordTelemetry } from './telemetry';
import type { createDiscordAskGeneration } from './generation';
import type { AdmittedInteraction } from './commands';
import type { DiscordKeyring } from './keys';
import { BACKGROUND_SIGN_IN_REQUIRED_CODE } from '~/auth/background/errors';
import { AgentTriggerExecutionError } from '~/agents/triggers/host';
import { DiscordKeyError, discordInboxScope } from './keys';
import { discordSnowflakeTime } from './telemetry';
import { discordAskReceipt } from './generation';
import { discordPrivateReply } from './webhook';
import { discordWebOrigin } from './commands';
import { discordHandle } from './normalize';
import copy from './locales/en.json';

/** Failed processing attempts before the member is told the command failed, unless configured. */
const maxAttempts = 5;
const ownerSchema = z.object({ userId: z.string().min(1), revision: z.uuid() });
/**
 * Queued payloads and saved replies keep the admission-time sender as `askOwner`, the name every
 * release reads and writes, so a job survives a rolling deploy in either direction.
 */
function stored(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const { askOwner, ...rest } = value as Record<string, unknown>;
  return askOwner === undefined ? rest : { ...rest, sender: askOwner };
}
/** Only its sender sees it. Their question was not run and is not kept, so they ask again. */
function signInReply(webBase: string): DiscordPrivateReply {
  const url = `${webBase.replace(/\/+$/, '')}${BACKGROUND_SIGN_IN_PATH}`;
  const button = { type: 2 as const, style: 5 as const, label: copy.signInOpen, url };
  return { content: copy.signIn, components: [{ type: 1, components: [button] }] };
}
const captured: z.ZodType<AdmittedInteraction> = z.object({
  applicationId: channelSnowflakeSchema,
  eventId: channelSnowflakeSchema,
  guildId: channelSnowflakeSchema,
  channelId: channelSnowflakeSchema,
  actorId: channelSnowflakeSchema,
  token: z.string().min(1).max(2048),
  command: z.enum(['link', 'status', 'confirm', 'ask']),
  commandId: channelSnowflakeSchema.optional(),
  actorHandle: z.string().regex(discordHandle).optional(),
  attachmentLimit: z.number().int().nonnegative().optional(),
  ask: z.object({ prompt: z.string().min(1).max(6000), public: z.boolean() }).optional(),
  sender: ownerSchema.optional(),
  reference: z.string().max(100).optional(),
  pin: z.string().max(64).optional(),
  installationId: z.uuid(),
  installationRevision: z.uuid(),
  applicationRevision: z.uuid(),
  bindingRevision: z.uuid().nullable(),
  registrationGeneration: z.uuid().nullable(),
});
export function createDiscordCommandWorker(deps: {
  effects: ReturnType<typeof createDiscordEffectStorage>;
  webhook: ReturnType<typeof createDiscordWebhookClient>;
  execute: (event: AdmittedInteraction, fence: DiscordEffectClaim) => Promise<DiscordPrivateReply>;
  keys: Pick<DiscordKeyring, 'seal' | 'open'>;
  scoped: <T>(tenantId: string | undefined, work: () => Promise<T>) => Promise<T>;
  timeoutMs: () => Promise<number>;
  /** `worker.maxAttempts`; a failed read keeps the default. */
  attempts?: () => Promise<number>;
  ask?: {
    generation: ReturnType<typeof createDiscordAskGeneration>;
    authorize: (
      event: AdmittedInteraction,
    ) => Promise<{ agentId: string; userId: string; revision: string } | null>;
    canUse: (userId: string, agentId: string) => Promise<boolean>;
    timing: () => Promise<{ workerPollMs: number; requestTimeoutMs: number }>;
    /** The turn key; `legacy` for a job queued by a release before sealed payloads. */
    key: (legacy: boolean) => Buffer;
    webBase: string;
  };
  dropped: () => void;
  telemetry?: DiscordTelemetry;
  now?: () => number;
}) {
  let cursor: string | undefined;
  const wall = deps.now ?? Date.now;
  /**
   * Walks applications with due rows from the cursor, wrapping once, until one yields a claim.
   * A sweep in which every candidate is blocked behind a leased lane head returns null, so the
   * caller backs off instead of spinning between blocked applications.
   */
  async function sweep(): Promise<{
    next: { applicationId: string; tenantId?: string };
    job: DiscordEffectClaim;
  } | null> {
    const start = cursor;
    let wrapped = false;
    for (;;) {
      const next = await deps.effects.discover(cursor);
      if (!next) {
        cursor = undefined;
        if (!start || wrapped) return null;
        wrapped = true;
        continue;
      }
      if (wrapped && start && next.applicationId > start) {
        cursor = undefined;
        return null;
      }
      cursor = next.applicationId;
      const job = await deps.scoped(next.tenantId, () => deps.effects.claim(next.applicationId));
      if (job) return { next, job };
    }
  }
  return async (): Promise<boolean> => {
    const found = await sweep();
    if (!found) return false;
    const { next, job } = found;
    let seen: Omit<DiscordWorkerDecision, 'outcome' | 'reason'> | undefined;
    let decision: Pick<DiscordWorkerDecision, 'outcome' | 'reason'> | undefined;
    const decide = (
      outcome: DiscordWorkerDecision['outcome'],
      reason: DiscordWorkerDecision['reason'],
    ) => {
      decision = { outcome, reason };
    };
    const step = deps.scoped(next.tenantId, async () => {
      const sample = job.clock;
      const now = sample ? () => sample.serverMs + performance.now() - sample.monotonicMs : wall;
      // Webhook clients take wall-clock dates; lease and retry storage use database time.
      const offset = Math.round(wall() - now());
      // Stored payloads and replies open only for the interaction they were sealed for.
      const bound = discordInboxScope(next.tenantId, job.applicationId, job.eventId);
      const open = (value: string) => deps.keys.open('inbox', value, bound);
      const seal = (value: string) => deps.keys.seal('inbox', value, bound);
      const view: NonNullable<typeof seen> = {
        correlationId: job.eventId,
        applicationId: job.applicationId,
        command: 'unknown',
        stage: job.stage,
        attempts: job.attempts,
        lagMs: now() - discordSnowflakeTime(job.eventId),
      };
      seen = view;
      deps.telemetry?.lease(1);
      // Every write is fenced on this lease. One that matched nothing means another worker owns
      // the row now, so this worker changed nothing and reports no decision.
      const fenced = async (write: Promise<boolean>) => {
        const landed = await write;
        if (!landed) decision = undefined;
        return landed;
      };
      const effects = {
        prepare: (...args: Parameters<typeof deps.effects.prepare>) =>
          fenced(deps.effects.prepare(...args)),
        defer: (...args: Parameters<typeof deps.effects.defer>) =>
          fenced(deps.effects.defer(...args)),
        finish: (...args: Parameters<typeof deps.effects.finish>) =>
          fenced(deps.effects.finish(...args)),
      };
      const discard = async () => {
        if (await fenced(deps.effects.discard(job))) deps.dropped();
      };
      let event: AdmittedInteraction;
      let revokePublic = false;
      let receipt: z.infer<typeof discordAskReceipt> | undefined;
      let prepared: DiscordPrivateReply | undefined;
      try {
        event = captured.parse(stored(JSON.parse(await open(job.encryptedPayload))));
        if (job.stage === 'reply') {
          const saved = JSON.parse(await open(job.encryptedReply ?? ''));
          if (saved.askOwner) event.sender = ownerSchema.parse(saved.askOwner);
          if (event.command === 'ask' && saved.generation)
            receipt = discordAskReceipt.parse(saved.generation);
          else {
            prepared = discordPrivateReply.parse(saved);
            revokePublic = event.command === 'ask' && saved.revokePublic === true;
          }
        }
      } catch (error) {
        // A key this pod cannot use (unset, or a rotation it has not seen) is a deployment state
        // that clears, so the row waits for a pod that can read it instead of being dropped.
        const retry = now() + Math.min(30000, 1000 * 2 ** Math.min(job.attempts, 5));
        if (
          error instanceof DiscordKeyError &&
          (error.code === 'unknown_key' || error.code === 'key_unavailable') &&
          retry < job.expiresAt.getTime() - 1000
        ) {
          decide('deferred', 'key_unavailable');
          await effects.defer(job, new Date(retry));
          return true;
        }
        decide('discarded', 'unreadable');
        await discard();
        return true;
      }
      view.command = event.command;
      if (event.eventId !== job.eventId || event.applicationId !== job.applicationId) {
        decide('discarded', 'mismatch');
        await discard();
        return true;
      }
      try {
        const confirmOrDeliver = async (reply?: DiscordPrivateReply) => {
          const timeout = await deps.timeoutMs();
          const remaining = job.leaseUntil.getTime() - now();
          if (remaining < 1) {
            decide('deferred', 'lease_lapsed');
            return false;
          }
          const outcome = await deps.webhook({
            applicationId: job.applicationId,
            token: event.token,
            expiresAt: new Date(+job.expiresAt + offset),
            attempts: job.attempts,
            timeoutMs: Math.min(timeout, remaining),
            reply,
            ...(revokePublic && { revokePublic }),
            ackDeadline: job.ackDeadline && new Date(+job.ackDeadline + offset),
            report: (call) =>
              deps.telemetry?.delivery({
                ...call,
                correlationId: job.eventId,
                applicationId: job.applicationId,
                command: view.command,
                attempts: job.attempts,
              }),
          });
          if (outcome.state === 'discard') {
            decide('discarded', 'delivery_discard');
            await discard();
            return false;
          }
          if (outcome.state === 'retry') {
            decide('deferred', 'delivery_retry');
            await effects.defer(job, new Date(+outcome.at - offset), outcome.consumedAckRetry);
            return false;
          }
          return true;
        };
        if (!revokePublic && event.command === 'ask' && deps.ask) {
          const { generation, authorize, canUse, key, webBase } = deps.ask;
          const access = await authorize(event);
          const owner = event.sender ?? access;
          if (
            !owner ||
            !access ||
            owner.userId !== access.userId ||
            owner.revision !== access.revision
          ) {
            if (receipt && owner && !(await canUse(owner.userId, receipt.agentId)))
              await generation.stop(receipt, owner.userId);
            revokePublic = event.ask?.public === true;
            const unlinked = event.bindingRevision ? copy.askLink : copy.unbound;
            prepared = { content: owner ? copy.accessChanged : unlinked };
            if (job.stage === 'processing') {
              decide('prepared', 'access_changed');
              await effects.prepare(job, seal(JSON.stringify({ ...prepared, revokePublic })));
              return true;
            }
          } else if (!discordWebOrigin(webBase)) {
            prepared = { content: copy.askUnconfigured };
            if (job.stage === 'processing') {
              decide('prepared', 'unconfigured');
              await effects.prepare(job, seal(JSON.stringify(prepared)));
              return true;
            }
          } else if (!receipt && !prepared) {
            if (!(await confirmOrDeliver())) return true;
            let result;
            try {
              result = {
                // The dispatch ends with this lease; a retry converges on the same turn.
                generation: await generation.start(
                  { ...event, sender: owner },
                  access.agentId,
                  key(!job.encryptedPayload.startsWith('v4:')),
                  AbortSignal.timeout(
                    Math.max(1, Math.floor(job.leaseUntil.getTime() - now() - 1000)),
                  ),
                ),
              };
            } catch (error) {
              if (
                !(error instanceof AgentTriggerExecutionError) ||
                error.certainty !== 'definite' ||
                error.retryable
              )
                throw error;
              result =
                error.code === BACKGROUND_SIGN_IN_REQUIRED_CODE
                  ? { ...signInReply(webBase), revokePublic: event.ask?.public === true }
                  : { content: copy.rejectedAnswer };
            }
            if ('generation' in result) decide('handoff', 'generation_started');
            else decide('prepared', 'generation_rejected');
            await effects.prepare(job, seal(JSON.stringify({ ...result, askOwner: owner })));
            return true;
          } else if (receipt) {
            const at = now();
            const timing = await deps.ask.timing();
            const cutoffAt = job.expiresAt.getTime() - timing.requestTimeoutMs - 3000;
            const answer = await generation.answer(
              receipt,
              owner.userId,
              webBase,
              at >= cutoffAt,
              event.attachmentLimit,
            );
            if (!answer || 'input' in answer) {
              let saved: string | undefined;
              if (answer && !receipt.inputShown) {
                if (!(await confirmOrDeliver(answer.input))) return true;
                // Keep the original generation and owner across restarts. A second pause
                // points at the same conversation, so its link needs no further edit.
                const generation = {
                  ...receipt,
                  responseMessageId: answer.responseMessageId,
                  inputShown: true,
                };
                saved = seal(JSON.stringify({ generation, askOwner: owner }));
              }
              if (answer && now() >= cutoffAt) {
                decide('discarded', 'expired');
                await discard();
                return true;
              }
              decide('deferred', 'generation_pending');
              // Long runs are checked less often: a tenth of their age, up to five seconds, and
              // never more often than the configured poll.
              const pause = Math.max(
                timing.workerPollMs,
                Math.min(5000, Math.floor(view.lagMs / 10)),
              );
              await fenced(
                deps.effects.poll(job, new Date(Math.min(now() + pause, cutoffAt)), saved),
              );
              return true;
            }
            prepared = answer;
          }
        }
        if (prepared || event.command === 'confirm') {
          if (!(await confirmOrDeliver(prepared))) return true;
          if (prepared) {
            decide('delivered', 'finished');
            await effects.finish(job);
            return true;
          }
        }
        const value = await deps.execute(event, job);
        const checked = discordPrivateReply.safeParse(value);
        if (!checked.success) {
          decide('discarded', 'invalid_reply');
          await discard();
          return true;
        }
        decide('prepared', 'executed');
        await effects.prepare(job, seal(JSON.stringify(checked.data)));
      } catch {
        const at = now() + Math.min(30000, 1000 * 2 ** Math.min(job.attempts, 5));
        // Only failed processing steps count toward the cap; delivery retries have their own.
        const limit = deps.attempts ? await deps.attempts().catch(() => maxAttempts) : maxAttempts;
        const exhausted =
          (job.stage === 'processing' && (job.failures ?? 0) + 1 >= limit) ||
          at >= job.expiresAt.getTime() - 1000;
        if (exhausted && job.stage === 'processing' && !revokePublic) {
          // Tell the member instead of letting the token lapse; delivery has its own retries.
          decide('prepared', 'failed');
          await effects.prepare(job, seal(JSON.stringify({ content: copy.failed })));
        } else if (exhausted) {
          decide('discarded', 'expired');
          await discard();
        } else {
          decide('deferred', 'error');
          await effects.defer(job, new Date(at), false, true, true);
        }
      }
      return true;
    });
    // A decision is reported only once its storage write landed; a failed write rejects instead.
    const settle = (landed: boolean) => {
      if (!seen) return;
      deps.telemetry?.lease(-1);
      if (decision && landed) deps.telemetry?.worker({ ...seen, ...decision });
    };
    return step.then(
      (value) => {
        settle(true);
        return value;
      },
      (error: unknown) => {
        settle(false);
        throw error;
      },
    );
  };
}
