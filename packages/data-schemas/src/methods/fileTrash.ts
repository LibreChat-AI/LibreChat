import type { FilePage, FilePageOptions, TrashedFile } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IMongoFile } from '~/types';
import { escapeRegExp } from '~/utils/string';

type Scope = { userId: string; tenantId?: string | null };
type Target = Scope & { fileId: string };
type TrashRecord = {
  user: string;
  file_id: string;
  tenantId?: string;
  source?: string;
  purgeStartedAt: Date;
};
type StoredTrash = Omit<TrashedFile, 'trashedAt' | 'purgeAfter'> & {
  _id: { toString(): string };
  trashedAt: Date;
  purgeAfter: Date;
};

interface FileTrashMethods {
  isTrashedFilePath(userId: string, paths: string[]): Promise<boolean>;
  isTrashedImagePath(userId: string, paths: string[]): Promise<boolean>;
  hasOtherImageReference(userId: string, path: string, fileId: string): Promise<boolean>;
  trashFile(target: Target, now: Date, purgeAfter: Date): Promise<boolean>;
  restoreFile(target: Target, now: Date): Promise<boolean>;
  listTrashedFiles(scope: Scope & FilePageOptions, now?: Date): Promise<FilePage<TrashedFile>>;
  retryTrashedFile(record: TrashRecord): Promise<void>;
  claimTrashedFile(now: Date, target?: Target, leaseHours?: number): Promise<TrashRecord | null>;
}

export function createFileTrashMethods(mongoose: typeof import('mongoose')): FileTrashMethods {
  const files = () => mongoose.models.File as Model<IMongoFile>;
  const owner = ({ userId, tenantId }: Scope) => ({ user: userId, tenantId: tenantId ?? null });

  async function isTrashedFilePath(userId: string, paths: string[]) {
    return (
      (await files().exists({
        user: userId,
        filepath: { $in: paths },
        trashedAt: { $ne: null },
      })) != null
    );
  }

  // Query and fragment decorate a local image URL without identifying different bytes.
  function physicalPaths(userId: string, paths: string[]) {
    const prefix = `/images/${userId}/`;
    const clean = [...new Set(paths.map((path) => path.split(/[?#]/, 1)[0]))];
    return clean
      .filter((path) => {
        const index = path.lastIndexOf(prefix);
        const name = index < 0 ? '' : path.slice(index + prefix.length);
        return (
          path.startsWith('/') &&
          name !== '' &&
          name !== '.' &&
          name !== '..' &&
          !/[/\\]/.test(name)
        );
      })
      .map((path) => new RegExp(`^${escapeRegExp(path)}(?:[?#]|$)`));
  }

  async function isTrashedImagePath(userId: string, paths: string[]) {
    return (
      (await files().exists({
        user: userId,
        source: { $in: ['local', null] },
        filepath: { $in: physicalPaths(userId, paths) },
        trashedAt: { $ne: null },
      })) != null
    );
  }

  async function hasOtherImageReference(userId: string, path: string, fileId: string) {
    return (
      (await files().exists({
        user: userId,
        file_id: { $ne: fileId },
        source: { $in: ['local', null] },
        filepath: { $in: physicalPaths(userId, [path]) },
        purgeStartedAt: null,
      })) != null
    );
  }

  async function trashFile(target: Target, now: Date, purgeAfter: Date) {
    const scope = { ...owner(target), file_id: target.fileId, trashedAt: null };
    const source = await files().findOne(scope).select('expiresAt expiredAt').lean();
    if (!source) return false;
    const deadline = new Date(
      Math.min(
        purgeAfter.getTime(),
        source.expiredAt?.getTime() ?? Infinity,
        source.expiresAt?.getTime() ?? Infinity,
      ),
    );
    if (deadline <= now) return false;
    // Match both observed deadlines so a concurrent lease update cannot be overwritten.
    const result = await files().updateOne(
      {
        ...scope,
        expiredAt: source.expiredAt ?? null,
        expiresAt: source.expiresAt ?? null,
        'storageOperations.deleting': null,
        'storageOperations.deletionPending': { $ne: true },
        'storageOperations.provisioning.0': { $exists: false },
      },
      {
        $set: { trashedAt: now, purgeAfter: deadline },
        $rename: { expiresAt: 'trashUploadExpiry' },
      },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  async function restoreFile(target: Target, now: Date) {
    const result = await files().updateOne(
      {
        ...owner(target),
        file_id: target.fileId,
        trashedAt: { $ne: null },
        purgeAfter: { $gt: now },
        purgeStartedAt: null,
        'storageOperations.deleting': null,
        'storageOperations.deletionPending': { $ne: true },
      },
      {
        $rename: { trashUploadExpiry: 'expiresAt' },
        $unset: { trashedAt: 1, purgeAfter: 1 },
      },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  async function listTrashedFiles(
    { limit = 100, before, ...scope }: Scope & FilePageOptions,
    now = new Date(),
  ) {
    const date = before && new Date(before.time);
    const rows = await files()
      .find({
        ...owner(scope),
        trashedAt: { $ne: null },
        purgeAfter: { $gt: now },
        ...(before && {
          $or: [{ trashedAt: { $lt: date } }, { trashedAt: date, _id: { $lt: before.id } }],
        }),
      })
      .select('file_id filename originalName context type bytes trashedAt purgeAfter')
      .sort({ trashedAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean<StoredTrash[]>();
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows[rows.length - 1];
    return {
      files: rows.map(({ _id, ...row }) => ({
        ...row,
        trashedAt: row.trashedAt.toISOString(),
        purgeAfter: row.purgeAfter.toISOString(),
      })),
      nextCursor: more && last ? `${last.trashedAt.getTime()}.${last._id.toString()}` : null,
    };
  }

  /** A claimed file cannot be restored after provider cleanup has started. An abandoned
   * claim becomes retryable; provider-level deletion still owns the storage lock. */
  async function claimTrashedFile(now: Date, target?: Target, leaseHours = 24) {
    const leaseEnd = new Date(now.getTime() - leaseHours * 3_600_000);
    const record = await files()
      .findOneAndUpdate(
        {
          ...(target
            ? { ...owner(target), file_id: target.fileId }
            : { purgeAfter: { $lte: now } }),
          trashedAt: { $ne: null },
          $or: [
            { purgeStartedAt: null },
            { purgeStartedAt: { $lte: leaseEnd } },
            target
              ? { purgeRetryable: true }
              : { purgeRetryable: true, purgeStartedAt: { $lt: now } },
          ],
        },
        { $set: { purgeStartedAt: now }, $min: { purgeAfter: now }, $unset: { purgeRetryable: 1 } },
        { new: true, timestamps: false, sort: { purgeAfter: 1 } },
      )
      .select({ text: 0 })
      .lean();
    return record ? { ...record, user: record.user.toString(), purgeStartedAt: now } : null;
  }

  async function retryTrashedFile(record: TrashRecord) {
    await files().updateOne(
      {
        file_id: record.file_id,
        user: record.user,
        tenantId: record.tenantId ?? null,
        purgeStartedAt: record.purgeStartedAt,
      },
      { $set: { purgeRetryable: true } },
      { timestamps: false },
    );
  }

  return {
    isTrashedFilePath,
    isTrashedImagePath,
    hasOtherImageReference,
    trashFile,
    restoreFile,
    listTrashedFiles,
    claimTrashedFile,
    retryTrashedFile,
  };
}
