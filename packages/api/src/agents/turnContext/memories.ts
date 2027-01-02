import type { AllMethods, CheckpointMemory } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ContextEntry } from './registry';
import type { TurnContextPin } from './pin';
import { ContextPartKeys } from '../systemParts';

export const isMemory = ({ key }: ContextEntry): boolean => key === ContextPartKeys.memory;

const isOld = (readAt: Date | string | undefined, until: Date | null): boolean =>
  until != null && new Date(readAt ?? 0) < until;

/** The pin without memories that were read before `until`; the resumed run reads them anew. */
function currentPin(pin: TurnContextPin, until: Date | null): TurnContextPin {
  const { memory, memoryUpdates, hasMemoryUpdates: _told, anchor, ...kept } = pin;
  const tells = memory != null || memoryUpdates != null || anchor?.some(isMemory) === true;
  if (!tells || !isOld(memory?.readAt, until)) return pin;
  return {
    ...kept,
    ...(anchor && { anchor: anchor.filter((entry) => !isMemory(entry)) }),
    keepLiveMemory: true,
  };
}

/** What a pause kept, as the run that goes on may use it. */
export async function readPausedPin(
  db: Pick<AllMethods, 'getMemoryCutoff'>,
  pin: TurnContextPin | undefined,
): Promise<TurnContextPin | undefined> {
  return pin?.memory ? currentPin(pin, await db.getMemoryCutoff(pin.memory.userId)) : pin;
}

/** What a run's checkpoints keep beside the state, so that its memories can be taken out again. */
export function checkpointMemory(pin: TurnContextPin | undefined): CheckpointMemory | undefined {
  return pin?.memory && pin.memoryUpdates?.length
    ? { ...pin.memory, lines: pin.memoryUpdates }
    : undefined;
}

/** Takes memories read before `until` out of what the jobs of a person's paused runs keep. */
export function createPausedMemoryCleaner(
  jobs: Pick<GenerationJobManagerClass, 'getAccountCleanupJobIdsForUser' | 'getJobStore'>,
): (userId: string, tenantId: string | undefined, until: Date) => Promise<void> {
  return async (userId, tenantId, until) => {
    const store = jobs.getJobStore();
    for (const id of await jobs.getAccountCleanupJobIdsForUser(userId, tenantId)) {
      const job = await store.getJob(id);
      const pin = job?.turnContextPin;
      const turnContextPin = pin && currentPin(pin, until);
      if (job && turnContextPin !== pin) {
        await store.updateJob(id, { turnContextPin }, job.createdAt);
      }
    }
  };
}
