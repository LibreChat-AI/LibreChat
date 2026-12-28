import type { Model } from 'mongoose';
import type { IProcessPresence } from '~/types';
import { createProcessPresenceModel } from '~/models/processPresence';
import { createDatabaseClock } from './resourceLock';

export interface ProcessPresenceMethods {
  /** Records that the process lives for another `ttlMs`. False when its record had run out or did
   *  not exist, which says that it was silent for a while. */
  renewProcessPresence: (processId: string, ttlMs: number) => Promise<boolean>;
  /** True only for a process whose record ran out `graceMs` ago. An unknown process is not gone. */
  isProcessGone: (processId: string, graceMs: number) => Promise<boolean>;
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
    async renewProcessPresence(processId, ttlMs) {
      const now = await readTime();
      const expiresAt = new Date(now.getTime() + ttlMs);
      /* `$max`: a renewal that arrives late must not take back what a later one wrote. */
      const kept = await model().updateOne(
        { _id: processId, expiresAt: { $gt: now } },
        { $max: { expiresAt } },
      );
      if (kept.matchedCount > 0) return true;
      await model().updateOne({ _id: processId }, { $max: { expiresAt } }, { upsert: true });
      return false;
    },
    async isProcessGone(processId, graceMs) {
      return (await model().exists({ _id: processId, expiresAt: await ranOut(graceMs) })) != null;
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
