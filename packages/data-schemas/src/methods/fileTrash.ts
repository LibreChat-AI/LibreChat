import type { TrashedFile } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IMongoFile } from '~/types';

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
  trashedAt: Date;
  purgeAfter: Date;
};

interface FileTrashMethods {
  isTrashedFilePath(userId: string, paths: string[]): Promise<boolean>;
  trashFile(target: Target, now: Date, purgeAfter: Date): Promise<boolean>;
  restoreFile(target: Target, now: Date): Promise<boolean>;
  listTrashedFiles(scope: Scope, now?: Date): Promise<TrashedFile[]>;
  retryTrashedFile(record: TrashRecord): Promise<void>;
  claimTrashedFile(now: Date, target?: Target): Promise<TrashRecord | null>;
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

  async function trashFile(target: Target, now: Date, purgeAfter: Date) {
    const result = await files().updateOne(
      {
        ...owner(target),
        file_id: target.fileId,
        trashedAt: null,
        $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }],
        'storageOperations.deleting': null,
        'storageOperations.deletionPending': { $ne: true },
        'storageOperations.provisioning.0': { $exists: false },
      },
      [
        {
          $set: {
            trashedAt: now,
            purgeAfter: {
              $min: [
                purgeAfter,
                { $ifNull: ['$expiredAt', purgeAfter] },
                { $ifNull: ['$expiresAt', purgeAfter] },
              ],
            },
            trashUploadExpiry: '$expiresAt',
          },
        },
        { $unset: 'expiresAt' },
      ],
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
      [
        {
          $set: {
            expiresAt: {
              $cond: [
                { $eq: [{ $type: '$trashUploadExpiry' }, 'date'] },
                '$trashUploadExpiry',
                '$$REMOVE',
              ],
            },
          },
        },
        { $unset: ['trashedAt', 'purgeAfter', 'trashUploadExpiry'] },
      ],
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  async function listTrashedFiles(scope: Scope, now = new Date()) {
    const rows = await files()
      .find({ ...owner(scope), trashedAt: { $ne: null }, purgeAfter: { $gt: now } })
      .select('file_id filename type bytes trashedAt purgeAfter -_id')
      .sort({ trashedAt: -1, file_id: 1 })
      .lean<StoredTrash[]>();
    return rows.map((row) => ({
      ...row,
      trashedAt: row.trashedAt.toISOString(),
      purgeAfter: row.purgeAfter.toISOString(),
    }));
  }

  /** A claimed file cannot be restored after provider cleanup has started. An abandoned
   * claim becomes retryable; provider-level deletion still owns the storage lock. */
  async function claimTrashedFile(now: Date, target?: Target) {
    const leaseEnd = new Date(now.getTime() - 24 * 60 * 60 * 1000);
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
            ...(target ? [{ purgeRetryable: true }] : []),
          ],
        },
        { $set: { purgeStartedAt: now }, $unset: { purgeRetryable: 1 } },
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
    trashFile,
    restoreFile,
    listTrashedFiles,
    claimTrashedFile,
    retryTrashedFile,
  };
}
