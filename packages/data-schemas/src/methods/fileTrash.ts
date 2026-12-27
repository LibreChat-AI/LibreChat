import type {
  FileListSortOrder,
  FilePageOptions,
  TrashPage,
  TrashedFile,
} from 'librechat-data-provider';
import type { QueryFilter, Model, SortOrder } from 'mongoose';
import type { IMongoFile } from '~/types';
import { buildCursorPredicate, decodeFileCursor, encodeFileCursor } from './fileCursor';
import { getSettledSearchUploads } from './fileStorage';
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

export type ListTrashedFilesOptions = Scope &
  FilePageOptions & {
    cursor?: string;
    search?: string;
    sortOrder?: FileListSortOrder;
    includeTotal?: boolean;
    cursorFormat?: 'opaque' | 'legacy';
  };

interface FileTrashMethods {
  isTrashedFilePath(userId: string, paths: string[]): Promise<boolean>;
  /** Takes local paths, and full URLs for images kept in remote storage. */
  isTrashedImagePath(userId: string, paths: string[]): Promise<boolean>;
  hasOtherImageReference(userId: string, path: string, fileId: string): Promise<boolean>;
  /** Search uploads without an answer count as finished when they started before `settledBefore`. */
  trashFile(target: Target, now: Date, purgeAfter: Date, settledBefore?: Date): Promise<boolean>;
  restoreFile(target: Target, now: Date): Promise<boolean>;
  listTrashedFiles(scope: ListTrashedFilesOptions, now?: Date): Promise<TrashPage>;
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

  // Query and fragment decorate an image URL without identifying different bytes.
  function physicalPaths(userId: string, paths: string[], remote = false) {
    const prefix = `/images/${userId}/`;
    const clean = [...new Set(paths.map((path) => path.split(/[?#]/, 1)[0]))];
    return clean
      .filter((path) => {
        const index = path.lastIndexOf(prefix);
        const name = index < 0 ? '' : path.slice(index + prefix.length);
        return (
          (remote ? /^https?:\/\//.test(path) : path.startsWith('/')) &&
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
        trashedAt: { $ne: null },
        $or: [
          { source: { $in: ['local', null] }, filepath: { $in: physicalPaths(userId, paths) } },
          {
            source: { $nin: ['local', null] },
            filepath: { $in: physicalPaths(userId, paths, true) },
          },
        ],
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

  async function trashFile(target: Target, now: Date, purgeAfter: Date, settledBefore?: Date) {
    const scope = { ...owner(target), file_id: target.fileId, trashedAt: null };
    const source = await files()
      .findOne(scope)
      .select('expiresAt expiredAt storageOperations')
      .lean();
    if (!source) return false;
    const searchUploads = getSettledSearchUploads(source.storageOperations, settledBefore);
    if (!searchUploads) return false;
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
        ...(searchUploads.length > 0
          ? { 'storageOperations.provisioning': { $eq: searchUploads.map(({ token }) => token) } }
          : { 'storageOperations.provisioning.0': { $exists: false } }),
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
    {
      limit = 100,
      before,
      cursor,
      search,
      sortOrder = 'desc',
      includeTotal = false,
      cursorFormat = 'opaque',
      ...scope
    }: ListTrashedFilesOptions,
    now = new Date(),
  ): Promise<TrashPage> {
    let decoded = null;
    if (cursor) {
      decoded = decodeFileCursor(cursor, {
        sortBy: 'trashedAt',
        sortOrder,
        allowLegacyTimestamp: true,
      });
    } else if (before) {
      decoded = {
        sortBy: 'trashedAt' as const,
        sortOrder,
        value: new Date(before.time),
        id: before.id,
      };
    }

    const baseScope: Record<string, unknown> = {
      ...owner(scope),
      trashedAt: { $exists: true, $ne: null },
      purgeAfter: { $gt: now },
    };
    const filterClauses: Record<string, unknown>[] = [];
    if (search) {
      const pattern = new RegExp(escapeRegExp(search), 'i');
      filterClauses.push({ $or: [{ filename: pattern }, { originalName: pattern }] });
    }

    const baseFilter: QueryFilter<IMongoFile> =
      filterClauses.length > 0 ? { $and: [baseScope, ...filterClauses] } : baseScope;
    const pageFilter: QueryFilter<IMongoFile> = decoded
      ? {
          $and: [
            baseScope,
            ...filterClauses,
            buildCursorPredicate(decoded, { nullableField: false }),
          ],
        }
      : baseFilter;

    const direction: SortOrder = sortOrder === 'asc' ? 1 : -1;
    const shouldCount = includeTotal && !decoded;

    const [rows, total] = await Promise.all([
      files()
        .find(pageFilter)
        .select('file_id filename originalName context type bytes trashedAt purgeAfter')
        .sort({ trashedAt: direction, _id: direction })
        .limit(limit + 1)
        .lean<StoredTrash[]>(),
      shouldCount ? files().countDocuments(baseFilter) : Promise.resolve(undefined),
    ]);

    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows[rows.length - 1];
    let nextCursor: string | null = null;
    if (more && last) {
      if (cursorFormat === 'legacy' && sortOrder === 'desc') {
        nextCursor = `${last.trashedAt.getTime()}.${last._id.toString()}`;
      } else {
        nextCursor = encodeFileCursor({
          sortBy: 'trashedAt',
          sortOrder,
          value: last.trashedAt,
          id: last._id.toString(),
        });
      }
    }
    return {
      files: rows.map(({ _id, ...row }) => ({
        ...row,
        trashedAt: row.trashedAt.toISOString(),
        purgeAfter: row.purgeAfter.toISOString(),
      })),
      nextCursor,
      ...(total !== undefined ? { total } : {}),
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
        { returnDocument: 'after', timestamps: false, sort: { purgeAfter: 1 } },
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
