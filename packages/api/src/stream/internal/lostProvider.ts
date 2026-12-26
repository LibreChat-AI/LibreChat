import { logger } from '@librechat/data-schemas';
import type { GenerationFenceStorage } from '@librechat/data-schemas';
import { generationWriteEpoch, PROVIDER_LEASE_CLOCK_LUA } from './providerLease';
import { getSafeErrorMetadata } from '~/utils/errors';

/** How often the servers look for runs whose process died; one of them does it each time. */
export const LOST_PROVIDER_SWEEP_MS = 15_000;
/** For how long the look of one server counts for all. Shorter than the time between two looks, or a
 * server would find its own last one still counting and skip every other look. */
const LOST_PROVIDER_LOOK_MS = 10_000;
/** How long a server has to end a run it took over before another one may. */
export const LOST_PROVIDER_CLAIM_MS = 60_000;

/** One start of a run whose process stopped renewing its lease, or died before it had one. */
export interface LostProvider {
  streamId: string;
  createdAt: number;
  provider: string;
}

/** What keeping the old owner from saving needs to know about its run. */
interface OwnedJob {
  streamId: string;
  userId: string;
  tenantId?: string;
  conversationId?: string;
  createdAt: number;
  providerWritesFenced?: boolean;
  providerWriteEpoch?: number;
}

export interface LostProviderStore {
  /** Empty for every server but one per `everyMs`. Without `startWithinMs`, only started runs. */
  findLostProviders(
    afterMs: number,
    everyMs: number,
    startWithinMs?: number,
  ): Promise<LostProvider[]>;
  /** One winner. From here on the old owner can neither start, renew nor drain. */
  claimLostProvider(
    lost: LostProvider,
    afterMs: number,
    claimMs: number,
    startWithinMs?: number,
  ): Promise<boolean>;
  /** Counts the provider as drained, once `epoch` keeps its owner from saving. */
  releaseLostProvider(lost: LostProvider, epoch?: number): Promise<boolean>;
  getJob(streamId: string): Promise<OwnedJob | null>;
}

/**
 * A lease that ran out for `ARGV[3]` ms belongs to a process that is gone, or to one cut off for
 * so long that its next renewal is refused. A run whose own rescuer died is claimed again.
 *
 * A run without a start has no lease. It is claimed `ARGV[5]` ms after it was created or resumed,
 * except where living runs may take longer: the stream of a subagent, which never starts one, a
 * resumed event agent, which starts after its setup, and a resumed background response, which its
 * queue starts again. It is not marked as started, since it tells others that nothing has run.
 */
export const CLAIM_LOST_PROVIDER_LUA: string =
  PROVIDER_LEASE_CLOCK_LUA +
  `
if redis.call('HGET', KEYS[1], 'createdAt') ~= ARGV[1] or
   redis.call('HGET', KEYS[1], 'status') ~= 'running' or
   redis.call('HGET', KEYS[1], 'providerExecutionId') ~= ARGV[2] then return 0 end
local started = redis.call('HGET', KEYS[1], 'providerExecutionStartedId')
if started and started ~= ARGV[2] then return 0 end
if redis.call('HGET', KEYS[1], 'providerLeaseRevoked') == ARGV[2] then
  local claimed = tonumber(redis.call('HGET', KEYS[1], 'providerLossClaimedUntil'))
  if not claimed or now < claimed then return 0 end
elseif not started then
  local function has(name) return redis.call('HEXISTS', KEYS[1], name) == 1 end
  if ARGV[5] == '' or redis.call('HGET', KEYS[1], 'providerDrained') ~= '1' or
     has('subagentTaskId') then return 0 end
  if has('preResumeProvenance') and (has('agentEventDeliveryKey') or has('agentEventInvocationKey') or
     redis.call('HGET', KEYS[1], 'terminalPersistenceOwner') == 'external') then return 0 end
  local since = tonumber(redis.call('HGET', KEYS[1], 'lastActiveAt') or ARGV[1])
  if not since or now < since + tonumber(ARGV[5]) then return 0 end
  redis.call('HSET', KEYS[1], 'providerDrained', '0')
else
  local expires = tonumber(redis.call('HGET', KEYS[1], 'providerLeaseExpiresAt'))
  if redis.call('HGET', KEYS[1], 'providerDrained') ~= '0' or
     not expires or now < expires + tonumber(ARGV[3]) then return 0 end
end
redis.call('HSET', KEYS[1], 'providerLeaseRevoked', ARGV[2],
  'providerLossClaimedUntil', tostring(now + tonumber(ARGV[4])))
return 1
`;

export const RELEASE_LOST_PROVIDER_LUA = `
if redis.call('HGET', KEYS[1], 'createdAt') ~= ARGV[1] or
   redis.call('HGET', KEYS[1], 'status') ~= 'running' or
   redis.call('HGET', KEYS[1], 'providerExecutionId') ~= ARGV[2] or
   redis.call('HGET', KEYS[1], 'providerLeaseRevoked') ~= ARGV[2] then return 0 end
if ARGV[3] ~= '' then redis.call('HSET', KEYS[1], 'providerWriteEpoch', ARGV[3]) end
redis.call('HSET', KEYS[1], 'providerDrained', '1')
return 1
`;

/** Raises the run's write number, so that a late save of its old owner matches nothing. */
async function fenceOwner(
  job: OwnedJob,
  fence: Pick<GenerationFenceStorage, 'advance'> | undefined,
): Promise<number | undefined> {
  const epoch = (job.providerWriteEpoch ?? generationWriteEpoch(job.createdAt)) + 1;
  const scope = {
    user: job.userId,
    tenantId: job.tenantId,
    conversationId: job.conversationId ?? job.streamId,
  };
  if (epoch >= generationWriteEpoch(job.createdAt + 1) || !(await fence?.advance(scope, epoch)))
    return undefined;
  return epoch;
}

/** Ends the runs whose process died. A run it fails to end is taken over again later. */
export async function endLostProviders({
  store,
  fence,
  afterMs,
  startWithinMs,
  stopping,
  end,
}: {
  store: LostProviderStore;
  fence?: Pick<GenerationFenceStorage, 'advance'>;
  afterMs: number;
  /** How long a run may go without a first lease. Unset where runs have none. */
  startWithinMs?: number;
  /** Set when this server shuts down: the runs it has not taken over yet are left to another. */
  stopping: () => boolean;
  end: (lost: LostProvider) => Promise<void>;
}): Promise<void> {
  const later = ({ streamId }: LostProvider, reason: string) =>
    logger.warn(
      `[GenerationJobManager] A run whose process is gone is left for later, ${reason}: ${streamId}`,
    );
  const found = await store.findLostProviders(afterMs, LOST_PROVIDER_LOOK_MS, startWithinMs);
  for (const lost of found) {
    if (stopping()) return;
    try {
      if (!(await store.claimLostProvider(lost, afterMs, LOST_PROVIDER_CLAIM_MS, startWithinMs)))
        continue;
      const job = await store.getJob(lost.streamId);
      if (job?.createdAt !== lost.createdAt) continue;
      const epoch = job.providerWritesFenced ? await fenceOwner(job, fence) : undefined;
      if (job.providerWritesFenced && epoch == null) {
        later(lost, 'as its process may still save');
        continue;
      }
      if (!(await store.releaseLostProvider(lost, epoch))) {
        later(lost, 'as its job has changed');
        continue;
      }
      logger.warn(`[GenerationJobManager] Ending a run whose process is gone: ${lost.streamId}`);
      await end(lost);
    } catch (error) {
      logger.error(
        `[GenerationJobManager] Could not end a run whose process is gone: ${lost.streamId}`,
        getSafeErrorMetadata(error),
      );
    }
  }
}
