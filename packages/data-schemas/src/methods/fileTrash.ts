import type {
  AgentFileEntry,
  FileListSortOrder,
  TFile,
  FilePageOptions,
  TrashPage,
  TrashedFile,
} from 'librechat-data-provider';
import type { QueryFilter, Model, SortOrder } from 'mongoose';
import type { FileStorageDeleteClaim, IMongoFile } from '~/types';
import { buildCursorPredicate, decodeFileCursor, encodeFileCursor } from './fileCursor';
import { deletionCutoff, getSettledSearchUploads } from './fileStorage';
import { RECHECK_MS, UNHELD_CONTEXTS } from './fileHolds';
import { createDatabaseClock } from './resourceLock';
import { findReusedFiles } from './usedFiles';
import { escapeRegExp } from '~/utils/string';
import { BATCH } from './retentionFiles';
import logger from '../config/winston';

type Scope = { userId: string; tenantId?: string | null };
type Target = Scope & { fileId: string };
type Batch = { limit: number; additional: TrashRecord[] };
type TrashRecord = {
  user: string;
  file_id: string;
  tenantId?: string;
  source?: string;
  purgeStartedAt: Date;
  purgeIntact?: boolean;
  purgeClaim?: FileStorageDeleteClaim['purgeClaim'];
  /** The Trash deadline to give back if this attempt removes nothing. Absent when an earlier
   *  attempt may have removed something, or when the deadline had already passed. */
  restorableUntil?: Date;
};
type StoredTrash = Omit<TrashedFile, 'trashedAt' | 'purgeAfter' | 'deletion'> & {
  _id: { toString(): string };
  trashedAt: Date;
  purgeAfter: Date;
  purgeStartedAt?: Date | null;
  purgeRetryable?: boolean;
  storageOperations?: { deletionPending?: boolean; heartbeat?: Date };
};

const DEFAULT_LEASE_HOURS = 24;

function getLeaseEnd(now: Date, leaseHours = DEFAULT_LEASE_HOURS): Date {
  return new Date(now.getTime() - leaseHours * 3_600_000);
}

/** A trashed record that still exists was not deleted. Says what became of an attempt. */
function getDeletionState(
  { purgeStartedAt, purgeRetryable, storageOperations }: StoredTrash,
  leaseEnd: Date,
  heartbeatCutoff?: Date,
): TrashedFile['deletion'] {
  if (storageOperations?.heartbeat && heartbeatCutoff) {
    return storageOperations.heartbeat > heartbeatCutoff ? 'running' : 'failed';
  }
  if (purgeStartedAt != null) {
    return !purgeRetryable && purgeStartedAt > leaseEnd ? 'running' : 'failed';
  }
  return storageOperations?.deletionPending ? 'failed' : undefined;
}

export type ListTrashedFilesOptions = Scope &
  FilePageOptions & {
    cursor?: string;
    search?: string;
    sortOrder?: FileListSortOrder;
    includeTotal?: boolean;
    cursorFormat?: 'opaque' | 'legacy';
    /** After this long without an answer, a purge claim counts as failed. */
    leaseHours?: number;
  };

interface FileTrashMethods {
  listAgentFiles(ids: string[], scope: Scope): Promise<AgentFileEntry[]>;
  isTrashedFilePath(userId: string, paths: string[]): Promise<boolean>;
  /** Takes local paths, and full URLs for images kept in remote storage. */
  isTrashedImagePath(userId: string, paths: string[]): Promise<boolean>;
  hasOtherImageReference(userId: string, path: string, fileId: string): Promise<boolean>;
  /** Search uploads without an answer count as finished when they started before `settledBefore`. */
  trashFile(target: Target, now: Date, purgeAfter: Date, settledBefore?: Date): Promise<boolean>;
  restoreFile(target: Target, now: Date): Promise<boolean>;
  /** Keeps files whose deletion started, so a failed one can be tried again. */
  listTrashedFiles(scope: ListTrashedFilesOptions, now?: Date): Promise<TrashPage>;
  /** `untouched` says the attempt removed nothing, which returns the file to plain Trash. */
  retryTrashedFile(record: TrashRecord, untouched?: boolean): Promise<void>;
  failTrashedFiles(targets: Target[]): Promise<void>;
  claimTrashedFile(
    now: Date,
    target?: Target,
    leaseHours?: number,
    batch?: Batch,
  ): Promise<TrashRecord | null>;
}

export function createFileTrashMethods(mongoose: typeof import('mongoose')): FileTrashMethods {
  const readTime = createDatabaseClock(mongoose);
  const files = () => mongoose.models.File as Model<IMongoFile>;
  const owner = ({ userId, tenantId }: Scope) => ({ user: userId, tenantId: tenantId ?? null });

  function visibleTrash(scope: Scope, now: Date) {
    // A deadline alone would hide a failure: claiming ends it, and it can pass after one.
    return {
      ...owner(scope),
      trashedAt: { $exists: true, $ne: null },
      $or: [
        { purgeAfter: { $gt: now } },
        { purgeStartedAt: { $ne: null } },
        { 'storageOperations.deletionPending': true },
      ],
    };
  }

  /** After the agent edit check, include a label only for entries in the caller's own Trash. */
  async function listAgentFiles(ids: string[], scope: Scope): Promise<AgentFileEntry[]> {
    const rows = await files()
      .find({ file_id: { $in: ids }, $or: [{ trashedAt: null }, visibleTrash(scope, new Date())] })
      .select({ text: 0 })
      .sort({ updatedAt: -1 })
      .lean<(TFile & { trashedAt?: Date | null })[]>();
    return rows.map((file) =>
      file.trashedAt == null
        ? file
        : { file_id: file.file_id, filename: file.filename, trashed: true },
    );
  }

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
      .select('expiresAt expiredAt storageOperations usage')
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
        usage: source.usage ?? null,
        expiredAt: source.expiredAt ?? null,
        expiresAt: source.expiresAt ?? null,
        'storageOperations.deleting': null,
        'storageOperations.deletionPending': { $ne: true },
        ...(searchUploads.length > 0
          ? { 'storageOperations.provisioning': { $eq: searchUploads.map(({ token }) => token) } }
          : { 'storageOperations.provisioning.0': { $exists: false } }),
      },
      {
        $set: { trashedAt: now, purgeAfter: deadline, trashUsage: source.usage ?? 0 },
        $rename: { expiresAt: 'trashUploadExpiry' },
      },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  // Move a dated upload into the ordinary retention sweep's hold queue atomically
  // with restoration. releaseHeldFiles checks live holders before expiry can claim it.
  function deadline(file: Pick<IMongoFile, 'context' | 'expiredAt' | 'retentionHold'>) {
    if ((!file.expiredAt && !file.retentionHold) || UNHELD_CONTEXTS.includes(file.context ?? ''))
      return;
    // Usage can be recorded before the message holding the upload is saved.
    return new Date(
      Math.max(
        file.expiredAt?.getTime() ?? 0,
        file.retentionHold?.getTime() ?? 0,
        Date.now() + RECHECK_MS,
      ),
    );
  }

  async function restoreFile(target: Target, now: Date) {
    const scope = {
      ...owner(target),
      file_id: target.fileId,
      trashedAt: { $ne: null },
      purgeAfter: { $gt: now },
      purgeStartedAt: null,
      'storageOperations.deleting': null,
      'storageOperations.deletionPending': { $ne: true },
    };
    const file = await files()
      .findOne(scope)
      .select('trashedAt trashUploadExpiry usage trashUsage context expiredAt +retentionHold')
      .lean();
    if (!file) return false;
    // Do not rearm the upload TTL on a staged file used on an older server.
    const candidate = {
      file_id: target.fileId,
      user: target.userId,
      trashedAt: file.trashedAt,
      trashUsage: file.trashUsage,
    };
    const hold = deadline(file);
    const reused =
      file.trashUploadExpiry &&
      ((file.trashUsage != null && (file.usage ?? 0) > file.trashUsage) ||
        (await findReusedFiles(mongoose, [candidate], target.tenantId ?? null)).has(candidate));
    const result = await files().updateOne(
      {
        ...scope,
        _id: file._id,
        trashedAt: file.trashedAt,
        expiredAt: file.expiredAt ?? null,
        usage: file.usage ?? null,
      },
      {
        ...(!reused && { $rename: { trashUploadExpiry: 'expiresAt' } }),
        ...(hold && { $max: { retentionHold: hold } }),
        $unset: {
          trashedAt: 1,
          purgeAfter: 1,
          trashUsage: 1,
          ...(reused && { trashUploadExpiry: 1 }),
          ...(hold && { expiredAt: 1 }),
        },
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
      leaseHours,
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

    const baseScope = visibleTrash(scope, now);
    const filterClauses: Record<string, unknown>[] = [];
    if (search) {
      const pattern = new RegExp(escapeRegExp(search), 'i');
      filterClauses.push({ $or: [{ filename: pattern }, { originalName: pattern }] });
    }

    const baseFilter: QueryFilter<IMongoFile> =
      filterClauses.length > 0 ? { $and: [baseScope, ...filterClauses] } : baseScope;
    const leaseEnd = getLeaseEnd(now, leaseHours);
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
        .select(
          'file_id filename originalName context type bytes trashedAt purgeAfter ' +
            'purgeStartedAt purgeRetryable storageOperations.deletionPending storageOperations.heartbeat',
        )
        .sort({ trashedAt: direction, _id: direction })
        .limit(limit + 1)
        .lean<StoredTrash[]>(),
      shouldCount ? files().countDocuments(baseFilter) : Promise.resolve(undefined),
    ]);

    const more = rows.length > limit;
    if (more) rows.pop();
    const cutoff = rows.some((row) => row.storageOperations?.heartbeat)
      ? deletionCutoff(await readTime())
      : undefined;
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
      files: rows.map((stored) => {
        const deletion = getDeletionState(stored, leaseEnd, cutoff);
        const {
          _id,
          purgeStartedAt: _startedAt,
          purgeRetryable: _retryable,
          storageOperations: _operations,
          ...row
        } = stored;
        return {
          ...row,
          trashedAt: row.trashedAt.toISOString(),
          purgeAfter: row.purgeAfter.toISOString(),
          ...(deletion && { deletion }),
        };
      }),
      nextCursor,
      ...(total !== undefined ? { total } : {}),
    };
  }

  /** A claimed file cannot be restored after provider cleanup has started. An abandoned
   * claim becomes retryable; provider-level deletion still owns the storage lock. */
  async function claim(
    now: Date,
    target?: Target,
    leaseHours?: number,
    clock?: Date,
    fresh = false,
  ) {
    const leaseEnd = getLeaseEnd(now, leaseHours);
    const untriedFilter = {
      purgeStartedAt: null,
      'storageOperations.deletionPending': { $ne: true },
    };
    // The record as it was: whether this is the first attempt decides what a failure may undo.
    const record = await files()
      .findOneAndUpdate(
        {
          ...(target
            ? { ...owner(target), file_id: target.fileId }
            : { purgeAfter: { $lte: now } }),
          trashedAt: { $ne: null },
          ...(!target && (fresh ? untriedFilter : { $nor: [untriedFilter] })),
          $or: [
            {
              'storageOperations.heartbeat': { $lte: deletionCutoff(clock ?? (await readTime())) },
              ...(target
                ? {}
                : { $or: [{ purgeStartedAt: null }, { purgeStartedAt: { $lt: now } }] }),
            },
            {
              'storageOperations.heartbeat': null,
              $or: [
                { purgeStartedAt: null },
                { purgeStartedAt: { $lte: leaseEnd } },
                target
                  ? { purgeRetryable: true }
                  : { purgeRetryable: true, purgeStartedAt: { $lt: now } },
              ],
            },
          ],
        },
        {
          // A crash during the reference scan has not removed anything. Storage acquisition
          // clears this proof atomically before a copy can go. Legacy attempts have no proof.
          $set: { purgeStartedAt: now, ...(fresh && { purgeIntact: true }) },
          $min: { purgeAfter: now },
          $unset: { purgeRetryable: 1, ...(target && { purgeIntact: 1 }) },
        },
        { returnDocument: 'before', timestamps: false, sort: { purgeAfter: 1 } },
      )
      .select('-text +retentionHold')
      .lean();
    if (!record) return null;
    const { purgeStartedAt, purgeAfter } = record;
    const untried = purgeStartedAt == null && purgeAfter != null && purgeAfter > now;
    return {
      ...record,
      purgeIntact: !target && (fresh || record.purgeIntact === true),
      ...(!target && { purgeClaim: { startedAt: now, usage: record.usage ?? null } }),
      user: record.user.toString(),
      purgeStartedAt: now,
      purgeRetryable: undefined,
      purgeAfter: purgeAfter != null && purgeAfter < now ? purgeAfter : now,
      ...(untried && { restorableUntil: purgeAfter }),
    };
  }

  /** Claim only files the caller can start deleting together. A slow provider
   * must not leave a queue of already checked files waiting for their turn. */
  async function claimTrashedFile(now: Date, target?: Target, leaseHours?: number, batch?: Batch) {
    if (target) return claim(now, target, leaseHours);
    const limit = Math.min(BATCH, batch?.limit ?? 1);
    for (;;) {
      const files = await claimTrashBatch(now, leaseHours, limit);
      if (!files) return null;
      if (!files.length) continue;
      const [first, ...others] = files;
      batch?.additional.push(...others);
      return first;
    }
  }

  /** Claim before checking references. A tenant-wide scan per file would read every
   * message once for each expired upload. An empty batch means all were kept. */
  async function claimTrashBatch(now: Date, leaseHours: number | undefined, limit: number) {
    const clock = await readTime();
    const groups = new Map<string | null, NonNullable<Awaited<ReturnType<typeof claim>>>[]>();
    let fresh = true;
    for (let i = 0; i < limit; i++) {
      let file = await claim(now, undefined, leaseHours, clock, fresh);
      if (!file && fresh) {
        fresh = false;
        file = await claim(now, undefined, leaseHours, clock);
      }
      if (!file) break;
      const tenant = file.tenantId ?? null;
      const group = groups.get(tenant) ?? [];
      group.push(file);
      groups.set(tenant, group);
    }
    if (!groups.size) return null;
    const pending: TrashRecord[] = [];
    for (const [tenantId, group] of groups) {
      let reused: Set<(typeof group)[number]>;
      try {
        reused = await findReusedFiles(mongoose, group, tenantId);
      } catch {
        logger.error('[files/trash] Could not verify reuse. Retrying on the next sweep.');
        await Promise.all(group.map((file) => retryTrashedFile(file, true)));
        continue;
      }
      for (const file of group) {
        // An older server can increment usage before it saves the new message.
        const inUse = file.trashUsage != null && (file.usage ?? 0) > file.trashUsage;
        if (!inUse && !reused.has(file)) {
          pending.push(file);
          continue;
        }
        // A prior attempt might already have removed a copy. Never advertise it as intact.
        if (!file.purgeIntact) {
          await retryTrashedFile(file);
          continue;
        }
        const hold = deadline(file);
        const restored = await files().updateOne(
          {
            _id: file._id,
            user: file.user,
            tenantId,
            trashedAt: file.trashedAt,
            expiredAt: file.expiredAt ?? null,
            purgeStartedAt: now,
            purgeIntact: true,
            'storageOperations.deleting': null,
            'storageOperations.deletionPending': { $ne: true },
            'storageOperations.deletionComplete': { $ne: true },
            'storageOperations.deletionReceipt': null,
          },
          {
            ...(hold && { $max: { retentionHold: hold } }),
            $unset: {
              ...(hold && { expiredAt: 1 }),
              trashedAt: 1,
              purgeAfter: 1,
              purgeStartedAt: 1,
              purgeIntact: 1,
              trashUploadExpiry: 1,
              trashUsage: 1,
            },
          },
          { timestamps: false },
        );
        if (!restored.matchedCount) await retryTrashedFile(file, true);
      }
    }
    return pending;
  }

  async function retryTrashedFile(record: TrashRecord, untouched?: boolean) {
    const claim = {
      file_id: record.file_id,
      user: record.user,
      tenantId: record.tenantId ?? null,
      purgeStartedAt: record.purgeStartedAt,
    };
    if (untouched && record.restorableUntil && record.restorableUntil > new Date()) {
      const released = await files().updateOne(
        { ...claim, 'storageOperations.deletionPending': { $ne: true } },
        {
          $set: { purgeAfter: record.restorableUntil },
          $unset: { purgeStartedAt: 1, purgeRetryable: 1 },
        },
        { timestamps: false },
      );
      if (released.modifiedCount === 1) return;
    }
    await files().updateOne(
      claim,
      {
        // An overlapping storage claim can clear the proof. A retry must never recreate it.
        $set: { purgeRetryable: true },
        ...(!untouched && { $unset: { purgeIntact: 1 } }),
      },
      { timestamps: false },
    );
  }

  /**
   * For a delete that did not claim these files through Trash and failed after removing part of
   * them: those in Trash are marked like a failed purge, so restore is not offered for them.
   */
  async function failTrashedFiles(targets: Target[]): Promise<void> {
    if (targets.length === 0) return;
    /* A `file_id` is not unique across people, so each record is matched with its owner. */
    await files().updateMany(
      {
        $or: targets.map((target) => ({ ...owner(target), file_id: target.fileId })),
        trashedAt: { $ne: null },
        purgeStartedAt: null,
      },
      { $set: { purgeStartedAt: new Date(), purgeRetryable: true } },
      { timestamps: false },
    );
  }

  return {
    listAgentFiles,
    failTrashedFiles,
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
