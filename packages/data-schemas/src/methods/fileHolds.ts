import { FileContext } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { IMongoFile } from '~/types';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';

/** Uploads made for an agent, an assistant, a skill or an avatar follow their own retention rules. */
export const UNHELD_CONTEXTS: string[] = [
  FileContext.agents,
  FileContext.assistants,
  FileContext.skill_file,
  FileContext.avatar,
];

/** What references an upload: a holder that never ends has no `expiredAt`. */
export type FileHolder = { expiredAt?: Date | null };

/** Most files one hold lookup carries, which bounds the size of Mongo's `$in` predicate. */
const BATCH = 256;

/**
 * Most times a hold that never ends reads the deadlines again after a concurrent change. Like the
 * other compare-and-set loops in this package it is a termination bound, not a tuning knob: it is
 * only reached when another writer changes one file's deadline between every read and write of one
 * call, which load alone does not produce, so raising it changes nothing a deployment could see and
 * lowering it only fails that case sooner. It stays a constant rather than a `configSchema` field
 * because every persistence method that holds would otherwise need the app config passed in, only
 * to tune a loop that runs once in practice.
 */
const SETTLE = 8;

/**
 * Makes a file safe for a holder that is about to reference it, before the reference is written.
 * Retention follows the longest holder, and a hold never shortens a deadline:
 *
 * - a holder that never ends moves the file's deadline into `retentionHold` and clears it, so the
 *   file stays until nothing permanent references it and can be dated again from that mark;
 * - a holder that ends at `expiredAt` raises the file's deadline, or its mark, to that moment;
 * - an undated file is left alone either way.
 *
 * Only the holder owner's own files in the holder's tenant are touched, and not those that are
 * trashed, of a context that follows its own rules, or being deleted: a deletion claim comes first
 * and the reference is then written as it would be after an expiry a moment earlier. Each change
 * is a guarded single-document write, so it is safe against a concurrent sweep claim or another
 * hold in any order. These are bookkeeping writes and keep `updatedAt` as it is.
 * Resolves how many files changed.
 */
export async function holdFiles(
  mongoose: typeof import('mongoose'),
  ids: string[],
  scope: { user: string; tenantId?: string | null },
  holder: FileHolder,
  session?: ClientSession,
): Promise<number> {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0 || !mongoose.isObjectIdOrHexString(scope.user)) return 0;
  const File = mongoose.models.File as Model<IMongoFile>;
  const options = { timestamps: false as const, session };
  const until = holder.expiredAt;
  const hold = async (batch: string[]): Promise<number> => {
    const guard = {
      user: scope.user,
      tenantId: scope.tenantId ?? null,
      context: { $nin: UNHELD_CONTEXTS },
      trashedAt: null,
      'storageOperations.deleting': { $exists: false },
      'storageOperations.deletionPending': { $ne: true },
    };
    if (until != null) {
      const base = { ...guard, file_id: { $in: batch } };
      const dated = await File.updateMany(
        { ...base, expiredAt: { $ne: null, $lt: until } },
        { $set: { expiredAt: until } },
        options,
      );
      const held = await File.updateMany(
        { ...base, expiredAt: null, retentionHold: { $ne: null, $lt: until } },
        { $max: { retentionHold: until } },
        options,
      );
      return dated.modifiedCount + held.modifiedCount;
    }
    /**
     * The deadline has to be read to be copied into the mark, so each write is guarded on the value
     * that was read, and every file of a pass goes out in one bulk write whatever its deadline. A
     * concurrent hold can raise a deadline in between and leave its guard unmatched, so whatever is
     * still dated is read again until none is, which a raised deadline can only delay.
     */
    let changed = 0;
    for (let attempt = 0; attempt < SETTLE; attempt++) {
      const dated = await File.find({ ...guard, file_id: { $in: batch }, expiredAt: { $ne: null } })
        .select('file_id expiredAt')
        .session(session ?? null)
        .lean<Pick<IMongoFile, '_id' | 'expiredAt'>[]>();
      if (dated.length === 0) return changed;
      const result = await tenantSafeBulkWrite(
        File,
        dated.map(({ _id, expiredAt }) => ({
          updateOne: {
            filter: { ...guard, _id, expiredAt },
            update: { $unset: { expiredAt: 1 }, $max: { retentionHold: expiredAt } },
            timestamps: false,
          },
        })),
        { ordered: false, session },
      );
      changed += result.modifiedCount;
      if (result.modifiedCount === dated.length) return changed;
    }
    throw new Error('File holds did not settle: the deadlines kept changing');
  };
  let changed = 0;
  for (let start = 0; start < unique.length; start += BATCH) {
    changed += await hold(unique.slice(start, start + BATCH));
  }
  return changed;
}
