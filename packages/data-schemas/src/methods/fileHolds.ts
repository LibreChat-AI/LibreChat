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
 * How long a file a holder keeps waits before anyone looks at it again: a holder that never ends
 * moves the file's mark at least this far out, and the release that dates a file again looks at a
 * kept one again after the same time. It only has to outlast the moment between a hold and the
 * save that makes the reference visible, and it only paces the release's lookups, which the file
 * sweep's own interval and limit already bound, so it is a constant and not a `configSchema`
 * field: an upload can outlast its last permanent holder by about this long and no deployment
 * choice turns on it.
 */
export const RECHECK_MS: number = 24 * 60 * 60 * 1000;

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
 *   file stays until nothing permanent references it and can be dated again from that mark; the
 *   mark is never nearer than `RECHECK_MS`, and one already marked that is due sooner than half of
 *   that is pushed out to it, so a release that is due on the file cannot date it between this
 *   hold and the save that makes its reference visible;
 * - a holder that ends at `expiredAt` raises the file's deadline, or its mark, to that moment;
 * - an undated, unmarked file is left alone either way.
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
     * The deadline has to be read to be copied into the mark, so each write is guarded on the values
     * that were read, and every file of a pass goes out in one bulk write whatever its deadline. A
     * concurrent hold can change a file in between and leave its guard unmatched, so whatever still
     * needs a write is read again until nothing does, which a concurrent change can only delay.
     */
    let changed = 0;
    for (let attempt = 0; attempt < SETTLE; attempt++) {
      const now = Date.now();
      const files = await File.find({
        ...guard,
        file_id: { $in: batch },
        $or: [
          { expiredAt: { $ne: null } },
          { retentionHold: { $ne: null, $lt: new Date(now + RECHECK_MS / 2) } },
        ],
      })
        .select('file_id expiredAt +retentionHold')
        .session(session ?? null)
        .lean<Pick<IMongoFile, '_id' | 'expiredAt' | 'retentionHold'>[]>();
      if (files.length === 0) return changed;
      const result = await tenantSafeBulkWrite(
        File,
        files.map(({ _id, expiredAt, retentionHold }) => ({
          updateOne: {
            filter: {
              ...guard,
              _id,
              expiredAt: expiredAt ?? null,
              retentionHold: retentionHold ?? null,
            },
            update: {
              $unset: { expiredAt: 1 },
              $set: {
                retentionHold: new Date(
                  Math.max(
                    expiredAt?.getTime() ?? 0,
                    retentionHold?.getTime() ?? 0,
                    now + RECHECK_MS,
                  ),
                ),
              },
            },
            timestamps: false,
          },
        })),
        { ordered: false, session },
      );
      changed += result.modifiedCount;
      if (result.modifiedCount === files.length) return changed;
    }
    throw new Error('File holds did not settle: the deadlines kept changing');
  };
  let changed = 0;
  for (let start = 0; start < unique.length; start += BATCH) {
    changed += await hold(unique.slice(start, start + BATCH));
  }
  return changed;
}
