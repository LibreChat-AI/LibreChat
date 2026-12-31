import { FileSources } from 'librechat-data-provider';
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
import {
  DAY_MS,
  DEFAULT_TRASH_RETENTION_DAYS,
  findReusedFiles,
  getExtendedPurgeAfter,
  hasUsageIncreasedSinceTrash,
  isPurgeDeferredByReuse,
  isPurgeIntact,
} from './usedFiles';
import { buildCursorPredicate, decodeFileCursor, encodeFileCursor } from './fileCursor';
import { deletionCutoff, getSettledSearchUploads } from './fileStorage';
import { RECHECK_MS, UNHELD_CONTEXTS } from './fileHolds';
import { createDatabaseClock } from './resourceLock';
import { escapeRegExp } from '~/utils/string';
import { BATCH } from './retentionFiles';
import logger from '../config/winston';

type Scope = { userId: string; tenantId?: string | null };
type Target = Scope & { fileId: string };
type TrashIntactVerifier = (
  file: TrashRecord,
  options?: { signal?: AbortSignal },
) => Promise<boolean>;
type ClaimMode = 'fresh' | 'intact' | 'legacy';
type RetentionDaysResolver = (file: {
  user: string;
  tenantId?: string;
}) => Promise<number | undefined>;
type RestoreOptions = {
  leaseHours?: number;
  retentionDays?: number;
  verifyIntact?: TrashIntactVerifier;
};
type Batch = {
  limit: number;
  additional: TrashRecord[];
  retentionDays?: number | RetentionDaysResolver;
  verifyIntact?: TrashIntactVerifier;
};
type TrashRecord = {
  user: string;
  file_id: string;
  tenantId?: string;
  source?: string;
  filepath?: string;
  storageKey?: string;
  storageRegion?: string;
  metadata?: IMongoFile['metadata'];
  purgeStartedAt: Date;
  purgeIntact?: boolean;
  purgeIntactAt?: Date;
  /** True when a prior sweep refused this file due to cleanup settings (modern or legacy). */
  cleanupRefused?: true;
  purgeClaim?: FileStorageDeleteClaim['purgeClaim'];
  /** The Trash deadline to give back if this attempt removes nothing. Absent when an earlier
   *  attempt may have removed something, or when the deadline had already passed. */
  restorableUntil?: Date;
};
type StoredTrash = Omit<
  TrashedFile,
  'trashedAt' | 'purgeAfter' | 'deletion' | 'restorable' | 'unverified'
> & {
  _id: IMongoFile['_id'];
  user: { toString(): string };
  tenantId?: string;
  trashedAt: Date;
  purgeAfter: Date;
  purgeStartedAt?: Date | null;
  purgeRetryable?: boolean;
  purgeIntact?: boolean;
  purgeIntactAt?: Date;
  usage?: number;
  trashUsage?: number;
  trashUsageAt?: Date;
  expiredAt?: Date;
  trashUploadExpiry?: Date;
  source?: string;
  filepath?: string;
  storageKey?: string;
  storageRegion?: string;
  metadata?: IMongoFile['metadata'];
  storageOperations?: IMongoFile['storageOperations'];
};

const DEFAULT_LEASE_HOURS = 24;
const LIST_VERIFY_CONCURRENCY = 4;
/** Fixed UI responsiveness cap for GET /api/files/trash; rows unanswered in time emit
 *  `unverified: true` so manual Restore runs the full check under configured provider timeouts. */
const LIST_VERIFY_BUDGET_MS = 3_000;
const STARTUP_GRACE_SUMMARY_MAX_TIME_MS = 10_000;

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
    retentionDays?: number;
    verifyConcurrency?: number;
    verifyIntact?: TrashIntactVerifier;
  };

type CleanupGraceSummary = { count: number; earliestAt?: Date; latestAt?: Date };

interface FileTrashMethods {
  listAgentFiles(ids: string[], scope: Scope): Promise<AgentFileEntry[]>;
  isTrashedFilePath(userId: string, paths: string[]): Promise<boolean>;
  /** Takes local paths, full URLs for remote images, and optional remote storage keys. */
  isTrashedImagePath(userId: string, paths: string[], storageKeys?: string[]): Promise<boolean>;
  hasOtherImageReference(userId: string, path: string, fileId: string): Promise<boolean>;
  /** Search uploads without an answer count as finished when they started before `settledBefore`. */
  trashFile(target: Target, now: Date, purgeAfter: Date, settledBefore?: Date): Promise<boolean>;
  restoreFile(target: Target, now: Date, options?: RestoreOptions): Promise<boolean>;
  /** Keeps files whose deletion started, so a failed one can be tried again. */
  listTrashedFiles(scope: ListTrashedFilesOptions, now?: Date): Promise<TrashPage>;
  /** `untouched` says the attempt removed nothing, which returns the file to plain Trash. */
  retryTrashedFile(
    record: TrashRecord,
    untouched?: boolean,
    refusedAt?: Date | null,
  ): Promise<void>;
  postponeExpiredFileForGrace(
    file: { _id?: unknown; file_id: string },
    graceUntil: Date,
  ): Promise<boolean>;
  postponeTrashedFileForGrace(record: TrashRecord, graceUntil: Date): Promise<boolean>;
  getCleanupGraceSummary(now: Date): Promise<CleanupGraceSummary>;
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
    const prefixes = remote
      ? [`/images/${userId}/`, `/uploads/${userId}/`]
      : [`/images/${userId}/`];
    const clean = [...new Set(paths.map((path) => path.split(/[?#]/, 1)[0]))];
    return clean
      .filter((path) => {
        const prefix = prefixes.find((candidate) => path.lastIndexOf(candidate) >= 0);
        const name = prefix ? path.slice(path.lastIndexOf(prefix) + prefix.length) : '';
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

  const isSafeKeySegment = (value: string) =>
    value !== '' && value !== '.' && value !== '..' && !/[/\\\0]/.test(value);

  function trashedStorageKeys(userId: string, storageKeys?: string[]) {
    const prefixes = [`images/${userId}/`, `uploads/${userId}/`];
    return [...new Set(storageKeys ?? [])].filter((key) => {
      let rest = key;
      if (rest.startsWith('t/')) {
        const slash = rest.indexOf('/', 2);
        if (slash < 0 || !isSafeKeySegment(rest.slice(2, slash))) {
          return false;
        }
        rest = rest.slice(slash + 1);
      }
      const prefix = prefixes.find((candidate) => rest.startsWith(candidate));
      return prefix != null && isSafeKeySegment(rest.slice(prefix.length));
    });
  }

  async function isTrashedImagePath(userId: string, paths: string[], storageKeys?: string[]) {
    const keyMatchers = trashedStorageKeys(userId, storageKeys);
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
          ...(keyMatchers.length > 0
            ? [{ source: { $nin: ['local', null] }, storageKey: { $in: keyMatchers } }]
            : []),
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
        $set: {
          trashedAt: now,
          purgeAfter: deadline,
          trashUsage: source.usage ?? 0,
          trashUsageAt: now,
        },
        $rename: { expiresAt: 'trashUploadExpiry' },
        $unset: { cleanupGraceUntil: 1 },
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

  const idleStorage = {
    'storageOperations.deleting': null,
    'storageOperations.deletionPending': { $ne: true },
    'storageOperations.deletionComplete': { $ne: true },
    'storageOperations.deletionReceipt': null,
  };

  const hasActiveStorage = (ops?: IMongoFile['storageOperations']) =>
    Boolean(ops?.deleting || ops?.deletionPending || ops?.deletionComplete || ops?.deletionReceipt);

  async function verifyLegacyIntact(
    file: Pick<
      IMongoFile,
      | '_id'
      | 'file_id'
      | 'tenantId'
      | 'storageKey'
      | 'storageRegion'
      | 'metadata'
      | 'storageOperations'
    > & {
      source?: string;
      filepath?: string;
      user: string | { toString(): string };
      purgeStartedAt?: Date | null;
    },
    verifyIntact?: TrashIntactVerifier,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (hasActiveStorage(file.storageOperations)) return false;
    if (file.source === FileSources.text) {
      return (await files().exists({ _id: file._id, text: { $type: 'string' } })) != null;
    }
    if (!verifyIntact || !file.purgeStartedAt) return false;
    return (
      (await verifyIntact(
        {
          ...file,
          user: String(file.user),
          purgeStartedAt: file.purgeStartedAt,
        },
        signal ? { signal } : undefined,
      )) === true
    );
  }

  async function restoreFile(target: Target, now: Date, options?: RestoreOptions) {
    const leaseEnd = getLeaseEnd(now, options?.leaseHours);
    const baseScope = {
      ...owner(target),
      file_id: target.fileId,
      trashedAt: { $ne: null },
      'storageOperations.deleting': null,
      'storageOperations.deletionPending': { $ne: true },
    };
    const file = await files()
      .findOne({
        ...baseScope,
        $or: [
          { purgeAfter: { $gt: now }, purgeStartedAt: null },
          {
            ...idleStorage,
            purgeStartedAt: { $ne: null },
            $or: [{ purgeRetryable: true }, { purgeStartedAt: { $lte: leaseEnd } }],
          },
        ],
      })
      .select('-text +retentionHold +cleanupRefusedAt')
      .lean();
    if (!file) return false;
    const isLegacy = file.purgeStartedAt != null;
    const preserveLegacyRefusal =
      isLegacy &&
      file.cleanupRefusedAt === undefined &&
      !isPurgeIntact(file) &&
      !hasActiveStorage(file.storageOperations);
    const candidate = {
      file_id: target.fileId,
      user: target.userId,
      trashedAt: file.trashedAt,
      trashUsage: file.trashUsage,
      trashUsageAt: file.trashUsageAt,
      expiredAt: file.expiredAt,
      trashUploadExpiry: file.trashUploadExpiry,
    };
    const inUse = hasUsageIncreasedSinceTrash(file);
    const retentionMs = (options?.retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
    let reused = false;
    if (isLegacy || file.trashUploadExpiry) {
      if (inUse) {
        reused = true;
      } else {
        const found = await findReusedFiles(mongoose, [candidate], target.tenantId ?? null);
        reused = isLegacy
          ? isPurgeDeferredByReuse(candidate, found, now, retentionMs)
          : found.certain.has(candidate) || found.unmarkedTurnAt.has(candidate);
      }
    }
    if (
      isLegacy &&
      (!reused ||
        (!isPurgeIntact(file) && !(await verifyLegacyIntact(file, options?.verifyIntact))))
    ) {
      return false;
    }
    const hold = deadline(file);
    const result = await files().updateOne(
      {
        ...baseScope,
        ...(isLegacy
          ? { ...idleStorage, purgeStartedAt: file.purgeStartedAt }
          : { purgeAfter: { $gt: now }, purgeStartedAt: null }),
        ...(preserveLegacyRefusal && { cleanupRefusedAt: { $exists: false } }),
        _id: file._id,
        trashedAt: file.trashedAt,
        expiredAt: file.expiredAt ?? null,
        usage: file.usage ?? null,
      },
      {
        ...(preserveLegacyRefusal && { $set: { cleanupRefusedAt: now } }),
        ...(!reused && !isLegacy && { $rename: { trashUploadExpiry: 'expiresAt' } }),
        ...(hold && { $max: { retentionHold: hold } }),
        $unset: {
          trashedAt: 1,
          purgeAfter: 1,
          trashUsage: 1,
          trashUsageAt: 1,
          cleanupGraceUntil: 1,
          ...(isLegacy && {
            purgeStartedAt: 1,
            purgeRetryable: 1,
            purgeIntact: 1,
            purgeIntactAt: 1,
          }),
          ...((reused || isLegacy) && { trashUploadExpiry: 1 }),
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
      retentionDays,
      verifyConcurrency,
      verifyIntact,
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
          'file_id user tenantId filename originalName context type bytes trashedAt purgeAfter ' +
            'purgeStartedAt purgeRetryable purgeIntact purgeIntactAt usage trashUsage trashUsageAt ' +
            'expiredAt trashUploadExpiry source filepath storageKey storageRegion metadata ' +
            'storageOperations',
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
    const states = rows.map((stored) => getDeletionState(stored, leaseEnd, cutoff));
    const restorableIds = new Set<string>();
    const unverifiedIds = new Set<string>();
    const legacyRows = rows.filter((row, index) => {
      const ops = row.storageOperations;
      return (
        states[index] === 'failed' &&
        row.purgeStartedAt != null &&
        ops?.deleting == null &&
        !ops?.deletionPending &&
        !ops?.deletionComplete &&
        ops?.deletionReceipt == null
      );
    });
    if (legacyRows.length > 0) {
      const retentionMs = (retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
      const immediateVerify: StoredTrash[] = [];
      const needsLookup: Array<{
        row: StoredTrash;
        file_id: string;
        user: string;
        trashedAt: Date;
        trashUsage?: number;
        trashUsageAt?: Date;
        expiredAt?: Date;
        trashUploadExpiry?: Date;
      }> = [];
      for (const row of legacyRows) {
        if (hasUsageIncreasedSinceTrash(row)) {
          if (isPurgeIntact(row)) {
            restorableIds.add(row.file_id);
          } else {
            unverifiedIds.add(row.file_id);
            immediateVerify.push(row);
          }
        } else {
          needsLookup.push({
            row,
            file_id: row.file_id,
            user: String(row.user),
            trashedAt: row.trashedAt,
            trashUsage: row.trashUsage,
            trashUsageAt: row.trashUsageAt,
            expiredAt: row.expiredAt,
            trashUploadExpiry: row.trashUploadExpiry,
          });
        }
      }
      if (immediateVerify.length > 0 || needsLookup.length > 0) {
        const concurrency =
          typeof verifyConcurrency === 'number' &&
          Number.isInteger(verifyConcurrency) &&
          verifyConcurrency >= 1
            ? verifyConcurrency
            : LIST_VERIFY_CONCURRENCY;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let reuseResolved = needsLookup.length === 0;
        let settled = false;
        const budget = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve();
          }, LIST_VERIFY_BUDGET_MS);
          timer.unref?.();
        });
        const queue: StoredTrash[] = [...immediateVerify];
        let lookupDone = needsLookup.length === 0;
        let wakeWorkers: Array<() => void> = [];
        const notifyWorkers = () => {
          const pending = wakeWorkers;
          wakeWorkers = [];
          for (const wake of pending) wake();
        };
        const lookupWork =
          needsLookup.length === 0
            ? Promise.resolve()
            : (async () => {
                try {
                  let reused: Awaited<
                    ReturnType<typeof findReusedFiles<(typeof needsLookup)[number]>>
                  >;
                  try {
                    reused = await findReusedFiles(mongoose, needsLookup, scope.tenantId ?? null, {
                      signal: controller.signal,
                      maxTimeMS: LIST_VERIFY_BUDGET_MS,
                    });
                  } catch {
                    if (!settled && !controller.signal.aborted) {
                      logger.warn('[files/trash] Could not verify reuse while listing Trash');
                    }
                    return;
                  }
                  if (settled || controller.signal.aborted) return;
                  const reusedCandidates = needsLookup.filter((candidate) =>
                    isPurgeDeferredByReuse(candidate, reused, now, retentionMs),
                  );
                  reuseResolved = true;
                  for (const candidate of reusedCandidates) {
                    if (isPurgeIntact(candidate.row)) {
                      restorableIds.add(candidate.row.file_id);
                    } else {
                      unverifiedIds.add(candidate.row.file_id);
                      queue.push(candidate.row);
                    }
                  }
                } finally {
                  lookupDone = true;
                  notifyWorkers();
                }
              })();
        const workerCount = Math.min(concurrency, immediateVerify.length + needsLookup.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (!settled && !controller.signal.aborted) {
            const row = queue.shift();
            if (!row) {
              if (lookupDone) return;
              await new Promise<void>((resolve) => wakeWorkers.push(resolve));
              continue;
            }
            try {
              const intact = await verifyLegacyIntact(row, verifyIntact, controller.signal);
              if (settled || controller.signal.aborted) return;
              unverifiedIds.delete(row.file_id);
              if (intact) {
                restorableIds.add(row.file_id);
              }
            } catch {
              if (!settled && !controller.signal.aborted) {
                logger.warn('[files/trash] Could not verify stored file bytes while listing Trash');
              }
            }
          }
        });
        const verifyWork = Promise.all([lookupWork, ...workers]);
        verifyWork.catch(() => undefined);
        try {
          await Promise.race([verifyWork, budget]);
        } finally {
          clearTimeout(timer);
          settled = true;
          lookupDone = true;
          controller.abort();
          notifyWorkers();
          if (!reuseResolved) {
            for (const candidate of needsLookup) {
              unverifiedIds.add(candidate.row.file_id);
            }
          }
        }
      }
    }
    return {
      files: rows.map((stored, index) => {
        const deletion = states[index];
        return {
          file_id: stored.file_id,
          filename: stored.filename,
          ...(stored.originalName !== undefined && { originalName: stored.originalName }),
          ...(stored.context !== undefined && { context: stored.context }),
          type: stored.type,
          bytes: stored.bytes,
          trashedAt: stored.trashedAt.toISOString(),
          purgeAfter: stored.purgeAfter.toISOString(),
          ...(deletion && { deletion }),
          ...(restorableIds.has(stored.file_id) && { restorable: true }),
          ...(!restorableIds.has(stored.file_id) &&
            unverifiedIds.has(stored.file_id) && { unverified: true }),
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
    mode: ClaimMode = 'legacy',
    retentionMs = DEFAULT_TRASH_RETENTION_DAYS * DAY_MS,
  ) {
    const leaseEnd = getLeaseEnd(now, leaseHours);
    const untriedFilter = {
      purgeStartedAt: null,
      'storageOperations.deletionPending': { $ne: true },
    };
    let modeFilter: Record<string, unknown>;
    if (mode === 'fresh') {
      modeFilter = untriedFilter;
    } else if (mode === 'intact') {
      modeFilter = {
        ...idleStorage,
        purgeStartedAt: { $ne: null },
        purgeIntact: true,
        purgeIntactAt: { $ne: null },
        $expr: { $eq: ['$purgeIntactAt', '$purgeStartedAt'] },
      };
    } else {
      modeFilter = { $nor: [untriedFilter] };
    }
    const preserveIntact = mode === 'fresh' || mode === 'intact';
    // The record as it was: whether this is the first attempt decides what a failure may undo.
    const record = await files()
      .findOneAndUpdate(
        {
          ...(target
            ? { ...owner(target), file_id: target.fileId }
            : { purgeAfter: { $lte: now } }),
          trashedAt: { $ne: null },
          ...modeFilter,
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
          // A crash before storage acquisition has not removed anything. Storage acquisition
          // clears this proof atomically before a copy can go. Legacy attempts have no proof.
          $set: {
            purgeStartedAt: now,
            ...(preserveIntact && { purgeIntact: true, purgeIntactAt: now }),
          },
          $min: { purgeAfter: now },
          $unset: {
            purgeRetryable: 1,
            ...(!preserveIntact && { purgeIntact: 1, purgeIntactAt: 1 }),
          },
        },
        { returnDocument: 'before', timestamps: false, sort: { purgeAfter: 1 } },
      )
      .select('-text +retentionHold +cleanupRefusedAt')
      .lean();
    if (!record) return null;
    const { purgeStartedAt, purgeAfter } = record;
    const untried = purgeStartedAt == null && purgeAfter != null && purgeAfter > now;
    const idle = !hasActiveStorage(record.storageOperations);
    const legacyRefused =
      record.cleanupRefusedAt === undefined && purgeStartedAt != null && !isPurgeIntact(record);
    const cleanupRefused = idle && (record.cleanupRefusedAt instanceof Date || legacyRefused);
    return {
      ...record,
      purgeIntact: preserveIntact,
      ...(preserveIntact && { purgeIntactAt: now }),
      ...(cleanupRefused && { cleanupRefused: true as const }),
      ...(idle && legacyRefused && { legacyCleanupRefused: true as const }),
      ...(!target && {
        purgeClaim: { startedAt: now, usage: record.usage ?? null, retentionMs },
      }),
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
    if (target) {
      const clock = await readTime();
      return (
        (await claim(now, target, leaseHours, clock, 'fresh')) ??
        (await claim(now, target, leaseHours, clock, 'intact')) ??
        (await claim(now, target, leaseHours, clock, 'legacy'))
      );
    }
    const limit = Math.min(BATCH, batch?.limit ?? 1);
    for (;;) {
      const files = await claimTrashBatch(
        now,
        leaseHours,
        limit,
        batch?.retentionDays,
        batch?.verifyIntact,
      );
      if (!files) return null;
      if (!files.length) continue;
      const [first, ...others] = files;
      batch?.additional.push(...others);
      return first;
    }
  }

  /** Claim before checking references. A tenant-wide scan per file would read every
   * message once for each expired upload. An empty batch means all were kept. */
  async function claimTrashBatch(
    now: Date,
    leaseHours: number | undefined,
    limit: number,
    retentionDays?: number | RetentionDaysResolver,
    verifyIntact?: TrashIntactVerifier,
  ) {
    const clock = await readTime();
    const defaultRetentionMs =
      (typeof retentionDays === 'number' ? retentionDays : DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
    const ownerRetentionMs = new Map<string, Promise<number>>();
    const resolveRetentionMs = (file: { user: string; tenantId?: string }) => {
      if (typeof retentionDays !== 'function') return Promise.resolve(defaultRetentionMs);
      const key = `${file.tenantId ?? ''}:${file.user}`;
      let pending = ownerRetentionMs.get(key);
      if (!pending) {
        pending = retentionDays(file).then(
          (days) => (days ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS,
        );
        ownerRetentionMs.set(key, pending);
      }
      return pending;
    };
    const groups = new Map<string | null, NonNullable<Awaited<ReturnType<typeof claim>>>[]>();
    let mode: ClaimMode = 'fresh';
    for (let i = 0; i < limit; i++) {
      let file = await claim(now, undefined, leaseHours, clock, mode, defaultRetentionMs);
      while (!file && mode !== 'legacy') {
        mode = mode === 'fresh' ? 'intact' : 'legacy';
        file = await claim(now, undefined, leaseHours, clock, mode, defaultRetentionMs);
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
      const needsLookup = group.filter((file) => !hasUsageIncreasedSinceTrash(file));
      let reused: Awaited<ReturnType<typeof findReusedFiles<(typeof group)[number]>>> = {
        certain: new Set(),
        unmarkedTurnAt: new Map(),
      };
      if (needsLookup.length > 0) {
        try {
          reused = await findReusedFiles(mongoose, needsLookup, tenantId);
        } catch {
          logger.error('[files/trash] Could not verify reuse. Retrying on the next sweep.');
          await Promise.all(group.map((file) => retryTrashedFile(file, true)));
          continue;
        }
      }
      // Start independent per-owner policy lookups and legacy backing-storage checks in parallel,
      // bounded by this batch's claim `limit`.
      const outcomes = await Promise.all(
        group.map(async (file) => {
          // An older server can increment usage before it saves the new message.
          const inUse = hasUsageIncreasedSinceTrash(file);
          const certain = inUse || reused.certain.has(file);
          let fileRetentionMs = defaultRetentionMs;
          if (!certain) {
            try {
              fileRetentionMs = await resolveRetentionMs(file);
            } catch {
              logger.error(
                '[files/trash] Could not resolve Trash retention policy. Retrying on the next sweep.',
              );
              await retryTrashedFile(file, true);
              return null;
            }
            if (file.purgeClaim) file.purgeClaim.retentionMs = fileRetentionMs;
          }
          const extended = certain
            ? null
            : getExtendedPurgeAfter(file, reused.unmarkedTurnAt.get(file), fileRetentionMs);
          const defer = !certain && extended != null && extended > now;
          if (!certain && !defer) {
            return file;
          }
          // A prior attempt might already have removed a copy. Verify actual bytes for
          // legacy attempts that lack a current-claim purgeIntact before restoring or extending Trash.
          let intact = file.purgeIntact === true;
          if (!intact) {
            try {
              intact = await verifyLegacyIntact(file, verifyIntact);
            } catch {
              logger.error(
                '[files/trash] Could not verify stored file bytes. Retrying on the next sweep.',
              );
              await retryTrashedFile(file);
              return null;
            }
          }
          if (!intact) {
            await retryTrashedFile(file);
            return null;
          }
          const guard = {
            ...idleStorage,
            _id: file._id,
            user: file.user,
            tenantId,
            trashedAt: file.trashedAt,
            expiredAt: file.expiredAt ?? null,
            purgeStartedAt: now,
            ...(file.legacyCleanupRefused && { cleanupRefusedAt: { $exists: false } }),
            // Reclassify instead of extending Trash if an older server bumped usage mid-sweep.
            ...(!certain && { usage: file.usage ?? null }),
            ...(file.purgeIntact && { purgeIntact: true, purgeIntactAt: now }),
          };
          const hold = certain ? deadline(file) : undefined;
          const updated = await files().updateOne(
            guard,
            certain
              ? {
                  ...(file.legacyCleanupRefused && { $set: { cleanupRefusedAt: now } }),
                  ...(hold && { $max: { retentionHold: hold } }),
                  $unset: {
                    ...(hold && { expiredAt: 1 }),
                    trashedAt: 1,
                    purgeAfter: 1,
                    purgeStartedAt: 1,
                    purgeRetryable: 1,
                    purgeIntact: 1,
                    purgeIntactAt: 1,
                    trashUploadExpiry: 1,
                    trashUsage: 1,
                    trashUsageAt: 1,
                    cleanupGraceUntil: 1,
                  },
                }
              : {
                  $set: {
                    purgeAfter: extended!,
                    ...(file.legacyCleanupRefused && { cleanupRefusedAt: now }),
                  },
                  $unset: {
                    purgeStartedAt: 1,
                    purgeRetryable: 1,
                    purgeIntact: 1,
                    purgeIntactAt: 1,
                    cleanupGraceUntil: 1,
                  },
                },
            { timestamps: false },
          );
          if (!updated.matchedCount) await retryTrashedFile(file, file.purgeIntact === true);
          return null;
        }),
      );
      for (const file of outcomes) {
        if (file) pending.push(file);
      }
    }
    return pending;
  }

  async function retryTrashedFile(
    record: TrashRecord,
    untouched?: boolean,
    refusedAt?: Date | null,
  ) {
    const claim = {
      file_id: record.file_id,
      user: record.user,
      tenantId: record.tenantId ?? null,
      purgeStartedAt: record.purgeStartedAt,
    };
    const mark = refusedAt === undefined ? {} : { cleanupRefusedAt: refusedAt };
    if (untouched && record.restorableUntil && record.restorableUntil > new Date()) {
      const released = await files().updateOne(
        { ...claim, 'storageOperations.deletionPending': { $ne: true } },
        {
          $set: { purgeAfter: record.restorableUntil, ...mark },
          $unset: { purgeStartedAt: 1, purgeRetryable: 1, purgeIntact: 1, purgeIntactAt: 1 },
        },
        { timestamps: false },
      );
      if (released.modifiedCount === 1) return;
    }
    const unset = {
      ...(!untouched && { purgeIntact: 1, purgeIntactAt: 1 }),
      ...(refusedAt !== undefined && { cleanupGraceUntil: 1 }),
    };
    await files().updateOne(
      claim,
      {
        // An overlapping storage claim can clear the proof. A retry must never recreate it.
        $set: { purgeRetryable: true, ...mark },
        ...(Object.keys(unset).length > 0 && { $unset: unset }),
      },
      { timestamps: false },
    );
  }

  async function postponeExpiredFileForGrace(
    file: { _id?: unknown; file_id: string },
    graceUntil: Date,
  ): Promise<boolean> {
    const res = await files().updateOne(
      {
        ...(file._id != null ? { _id: file._id } : { file_id: file.file_id }),
        trashedAt: null,
        retentionHold: null,
        ...idleStorage,
        $or: [
          { cleanupRefusedAt: { $type: 'date' } },
          { cleanupRefusedAt: { $exists: false }, deletionAttempts: { $gte: 1 } },
        ],
      },
      {
        $max: { deletionRetryAt: graceUntil },
        $set: { cleanupRefusedAt: null, cleanupGraceUntil: graceUntil },
        $unset: { deletionAttempts: 1 },
      },
      { timestamps: false },
    );
    return res.modifiedCount === 1;
  }

  async function postponeTrashedFileForGrace(
    record: TrashRecord,
    graceUntil: Date,
  ): Promise<boolean> {
    const clear = record.purgeIntact === true;
    const res = await files().updateOne(
      {
        ...owner({ userId: record.user, tenantId: record.tenantId }),
        file_id: record.file_id,
        purgeStartedAt: record.purgeStartedAt,
        ...idleStorage,
      },
      {
        $max: { purgeAfter: graceUntil, deletionRetryAt: graceUntil },
        $set: {
          cleanupRefusedAt: null,
          cleanupGraceUntil: graceUntil,
          ...(!clear && { purgeRetryable: true }),
        },
        ...(clear && {
          $unset: { purgeStartedAt: 1, purgeRetryable: 1, purgeIntact: 1, purgeIntactAt: 1 },
        }),
      },
      { timestamps: false },
    );
    return res.modifiedCount === 1;
  }

  async function getCleanupGraceSummary(now: Date): Promise<CleanupGraceSummary> {
    const [row] = await files()
      .aggregate<CleanupGraceSummary>([
        {
          $match: {
            cleanupGraceUntil: { $gt: now },
            $or: [
              {
                trashedAt: null,
                retentionHold: null,
                expiredAt: { $lte: now },
                deletionRetryAt: { $gt: now },
              },
              { trashedAt: { $ne: null }, purgeAfter: { $gt: now } },
            ],
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            earliestAt: { $min: '$cleanupGraceUntil' },
            latestAt: { $max: '$cleanupGraceUntil' },
          },
        },
        { $project: { _id: 0 } },
      ])
      .option({ maxTimeMS: STARTUP_GRACE_SUMMARY_MAX_TIME_MS });
    return row ?? { count: 0 };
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
      {
        $set: { purgeStartedAt: new Date(), purgeRetryable: true, cleanupRefusedAt: null },
        $unset: { cleanupGraceUntil: 1 },
      },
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
    postponeExpiredFileForGrace,
    postponeTrashedFileForGrace,
    getCleanupGraceSummary,
  };
}
