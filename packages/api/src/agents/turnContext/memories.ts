import { describeLines } from '@librechat/data-schemas';
import type { AllMethods, CheckpointMemory } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { IJobStore } from '~/stream/interfaces/IJobStore';
import type { ContextEntry } from './registry';
import type { TurnContextPin } from './pin';
import { ContextPartKeys } from '../systemParts';

export const isMemory = ({ key }: ContextEntry): boolean => key === ContextPartKeys.memory;

/** The pin without memories that are not stored any more; the resumed run reads them anew. */
function currentPin(pin: TurnContextPin, live: readonly string[]): TurnContextPin {
  const { memory, memoryUpdates, hasMemoryUpdates: _told, anchor, ...kept } = pin;
  const tells = memory != null || memoryUpdates != null || anchor?.some(isMemory) === true;
  if (!tells || memory?.sources.every((source) => live.includes(source))) return pin;
  return {
    ...kept,
    ...(anchor && { anchor: anchor.filter((entry) => !isMemory(entry)) }),
    keepLiveMemory: true,
  };
}

/** What a pause kept, as the run that goes on may use it. */
export async function readPausedPin(
  db: Pick<AllMethods, 'getMemorySources'>,
  pin: TurnContextPin | undefined,
): Promise<TurnContextPin | undefined> {
  return pin?.memory ? currentPin(pin, await db.getMemorySources(pin.memory.userId)) : pin;
}

/** What a run's checkpoints keep beside the state, so that its memories can be taken out again. */
export function checkpointMemory(pin: TurnContextPin | undefined): CheckpointMemory | undefined {
  return pin?.memory && pin.memoryUpdates?.length
    ? { ...pin.memory, lines: describeLines(pin.memoryUpdates) }
    : undefined;
}

/** Checks a pause that was just stored: memories that changed before that are taken out again. */
export const createPauseCheck =
  (db: Pick<AllMethods, 'recheckMemory'>) =>
  (
    jobs: Pick<IJobStore, 'updateJob'>,
    id: string,
    createdAt: number,
    pin: TurnContextPin,
  ): Promise<void> =>
    db.recheckMemory(pin.memory, () =>
      jobs.updateJob(id, { turnContextPin: currentPin(pin, []) }, createdAt),
    );

/** Takes memories that are not among `live` out of what the jobs of a person's paused runs keep. */
export function createPausedMemoryCleaner(
  jobs: Pick<GenerationJobManagerClass, 'getAccountCleanupJobIdsForUser' | 'getJobStore'>,
): (userId: string, tenantId: string | undefined, live: string[]) => Promise<void> {
  return async (userId, tenantId, live) => {
    const store = jobs.getJobStore();
    for (const id of await jobs.getAccountCleanupJobIdsForUser(userId, tenantId)) {
      const job = await store.getJob(id);
      const pin = job?.turnContextPin;
      const turnContextPin = pin && currentPin(pin, live);
      if (job && turnContextPin !== pin) {
        await store.updateJob(id, { turnContextPin }, job.createdAt);
      }
    }
  };
}
