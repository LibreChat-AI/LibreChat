import type { Model } from 'mongoose';
import type { IProcessPresence } from '~/types';
import { createProcessPresenceModel } from '~/models/processPresence';
import { createDatabaseClock } from './resourceLock';

export interface ProcessPresenceMethods {
  /** Records that the process lives for another `ttlMs`. False when its record had run out or did
   *  not exist, which says that it was silent for a while. */
  renewProcessPresence: (
    processId: string,
    ttlMs: number,
    publicationFloor?: Date,
  ) => Promise<boolean>;
  /** True only for a process whose record ran out `graceMs` ago. An unknown process is not gone. */
  isProcessGone: (processId: string, graceMs: number) => Promise<boolean>;
  /** A prepared response can outlive its owner's presence row, or predate process tracking. */
  hasLiveProcess: (
    target: ({ id: string } | { except: string }) & { preparedAt?: Date },
    graceMs: number,
  ) => Promise<boolean>;
  /** All gone processes, the one that was silent for the shortest time first. */
  listGoneProcesses: (graceMs: number) => Promise<string[]>;
  /** Removes the row of a gone process once nothing of its runs is left. */
  removeGoneProcess: (processId: string, graceMs: number) => Promise<void>;
}

export function createProcessPresenceMethods(
  mongoose: typeof import('mongoose'),
): ProcessPresenceMethods {
  const readTime = createDatabaseClock(mongoose);
  const model = (): Model<IProcessPresence> => createProcessPresenceModel(mongoose);
  const ranOut = async (graceMs: number) => ({
    $lte: new Date((await readTime()).getTime() - graceMs),
  });

  return {
    async renewProcessPresence(processId, ttlMs, publicationFloor) {
      const now = await readTime();
      const expiresAt = new Date(now.getTime() + ttlMs);
      const renewal = { $max: { expiresAt, ...(publicationFloor && { publicationFloor }) } };
      /* `$max`: a renewal that arrives late must not take back what a later one wrote. */
      const kept = await model().updateOne({ _id: processId, expiresAt: { $gt: now } }, renewal);
      if (kept.matchedCount > 0) return true;
      await model().updateOne({ _id: processId }, renewal, { upsert: true });
      return false;
    },
    async isProcessGone(processId, graceMs) {
      return (await model().exists({ _id: processId, expiresAt: await ranOut(graceMs) })) != null;
    },
    async hasLiveProcess(target, graceMs) {
      const _id = 'id' in target ? target.id : { $ne: target.except };
      const deadline = (await readTime()).getTime() - graceMs;
      // During a rolling upgrade a process without a publication floor is still a possible owner.
      const before = target.preparedAt;
      return (
        (await model().exists({
          _id,
          expiresAt: { $gt: new Date(deadline) },
          ...(before && {
            $or: [{ publicationFloor: { $exists: false } }, { publicationFloor: { $lte: before } }],
          }),
        })) != null
      );
    },
    async listGoneProcesses(graceMs) {
      const rows = await model()
        .find({ expiresAt: await ranOut(graceMs) })
        .sort({ expiresAt: -1 })
        .lean();
      return rows.map((row) => row._id);
    },
    async removeGoneProcess(processId, graceMs) {
      await model().deleteOne({ _id: processId, expiresAt: await ranOut(graceMs) });
    },
  };
}
