import { FileContext } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { IMongoFile } from '~/types';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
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

/** Matches files whose deletion is not running or waiting to be retried. */
export const NOT_DELETING_FILTER = {
  'storageOperations.deleting': { $exists: false },
  'storageOperations.deletionPending': { $ne: true },
} as const;

/** Whether a file record has a deletion running or retained for retry. */
export function isFileDeleting(file: unknown): boolean {
  if (file == null || typeof file !== 'object' || !('storageOperations' in file)) {
    return false;
  }
  const ops = (
    file as { storageOperations?: { deleting?: unknown; deletionPending?: unknown } | null }
  ).storageOperations;
  return Boolean(ops?.deleting) || ops?.deletionPending === true;
}

/** The files a hold may touch: the owner's own, in their tenant, that nothing is deleting. */
function guard(scope: { user: string; tenantId?: string | null }) {
  return {
    user: scope.user,
    tenantId: scope.tenantId ?? null,
    context: { $nin: UNHELD_CONTEXTS },
    trashedAt: null,
    ...NOT_DELETING_FILTER,
  };
}

/**
 * Raises each file's deadline, or its mark when it has none, to the moment named for it. The two
 * guarded writes of every file go out in one bulk write, so the round trips do not depend on how
 * many files or distinct moments there are.
 */
async function raise(
  File: Model<IMongoFile>,
  owned: ReturnType<typeof guard>,
  files: Array<[string, number]>,
  session?: ClientSession,
): Promise<number> {
  const ops = files.flatMap(([file_id, time]) => {
    const until = new Date(time);
    const match = { ...owned, file_id };
    return [
      {
        updateOne: {
          filter: { ...match, expiredAt: { $ne: null, $lt: until } },
          update: { $set: { expiredAt: until } },
          timestamps: false as const,
        },
      },
      {
        updateOne: {
          filter: { ...match, expiredAt: null, retentionHold: { $ne: null, $lt: until } },
          update: { $max: { retentionHold: until } },
          timestamps: false as const,
        },
      },
    ];
  });
  return (await tenantSafeBulkWrite(File, ops, { ordered: false, session })).modifiedCount;
}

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
  const File = mongoose.models.File as Model<IMongoFile> | undefined;
  if (!File) return 0;
  const until = holder.expiredAt;
  const hold = async (batch: string[]): Promise<number> => {
    const owned = guard(scope);
    if (until != null) {
      return raise(
        File,
        owned,
        batch.map((id) => [id, until.getTime()]),
        session,
      );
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
        ...owned,
        file_id: { $in: batch },
        $or: [
          { expiredAt: { $ne: null } },
          { retentionHold: { $ne: null, $lt: new Date(now + RECHECK_MS / 2) } },
        ],
      })
        .select('file_id expiredAt +retentionHold +queuedUploadHold')
        .session(session ?? null)
        .lean<Pick<IMongoFile, '_id' | 'expiredAt' | 'retentionHold' | 'queuedUploadHold'>[]>();
      if (files.length === 0) return changed;
      const result = await tenantSafeBulkWrite(
        File,
        files.map(({ _id, expiredAt, retentionHold, queuedUploadHold }) => ({
          updateOne: {
            filter: {
              ...owned,
              _id,
              expiredAt: expiredAt ?? null,
              retentionHold: retentionHold ?? null,
              queuedUploadHold: queuedUploadHold ?? null,
            },
            update: {
              $unset: { expiredAt: 1 },
              $set: {
                // A late retry can renew its own provisional hold. A conversion or
                // a longer dated hold supersedes the upload marker.
                ...(queuedUploadHold != null &&
                  expiredAt == null &&
                  queuedUploadHold.getTime() === retentionHold?.getTime() && {
                    queuedUploadHold: new Date(now + RECHECK_MS),
                  }),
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

/** The owner a hold applies to: the user, in the tenant the write runs for. */
export function holdScope(user: string): { user: string; tenantId?: string } {
  const tenantId = getTenantId();
  return { user, tenantId: tenantId === SYSTEM_TENANT_ID ? undefined : tenantId };
}

/** One row of a batch: the owner and deadline it is saved with, and the files it references. */
export type HeldRow = { user?: unknown; expiredAt?: unknown; ids: string[] };

/**
 * Holds what a batch references. Each owner's rows are merged into one plan per file, forever when
 * any row that references it never ends and otherwise the latest deadline, so the round trips depend
 * on how many files the batch references and not on how many deadlines or rows it has.
 */
export async function holdRows(
  mongoose: typeof import('mongoose'),
  rows: HeldRow[],
): Promise<void> {
  const owners = new Map<string, Map<string, { forever: boolean; until: number }>>();
  for (const { user, expiredAt, ids } of rows) {
    if (user == null || ids.length === 0) continue;
    const owner = String(user);
    const files = owners.get(owner) ?? new Map<string, { forever: boolean; until: number }>();
    const until =
      expiredAt instanceof Date && !Number.isNaN(expiredAt.getTime()) ? expiredAt.getTime() : null;
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0) continue;
      const plan = files.get(id) ?? { forever: false, until: 0 };
      if (until == null) plan.forever = true;
      else plan.until = Math.max(plan.until, until);
      files.set(id, plan);
    }
    owners.set(owner, files);
  }
  const File = mongoose.models.File as Model<IMongoFile>;
  for (const [owner, files] of owners) {
    if (!mongoose.isObjectIdOrHexString(owner)) continue;
    const scope = holdScope(owner);
    const forever = [...files].filter(([, plan]) => plan.forever).map(([id]) => id);
    await holdFiles(mongoose, forever, scope, {});
    const dated = [...files].filter(([, plan]) => plan.until > 0);
    for (let start = 0; start < dated.length; start += BATCH) {
      const chunk = dated
        .slice(start, start + BATCH)
        .map(([id, plan]): [string, number] => [id, plan.until]);
      await raise(File, guard(scope), chunk);
    }
  }
}
