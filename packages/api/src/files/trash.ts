import { FileSources } from 'librechat-data-provider';
import {
  decodeFileCursor,
  InvalidFileCursorError,
  logger,
  SORT_ORDERS,
} from '@librechat/data-schemas';
import type { FileListSortOrder, TrashPage, TrashPurgeFailure } from 'librechat-data-provider';
import type { AppConfig, ListTrashedFilesOptions } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type {
  ExpiredFileSweepOptions,
  FileSweepHandle,
  SweepConfigLoader,
  SweepUserLookup,
} from './sweep';
import type { CleanupFile } from './eligibility';
import type { FileLockDeps } from './locks';
import {
  createExpiredFileSweepRequest,
  createOwnerConfigResolver,
  runInOwnerTenant,
  startExpiredFileSweep,
} from './sweep';
import {
  createCleanupGraceLog,
  formatCleanupGraceWarning,
  getCleanupGraceDeadline,
} from './eligibility';
import { parseStrictLimit, resolveMaxLimit, resolveMaxSearchLength } from './list';
import { findFileLocks, getSearchSettledBefore } from './locks';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getBasePath } from '~/utils/path';

type Scope = { userId: string; tenantId?: string | null };
type Target = Scope & { fileId: string };

interface TrashRequest extends Request {
  user?: { id?: string; tenantId?: string };
  config?: AppConfig;
}

type TrashRecord = CleanupFile & {
  file_id: string;
  user: string;
  tenantId?: string;
  filepath?: string;
  storageKey?: string;
  storageRegion?: string;
  purgeStartedAt: Date;
  cleanupRefused?: true;
};

type VerifyIntact = (file: TrashRecord, options?: { signal?: AbortSignal }) => Promise<boolean>;
type RetentionDaysResolver = (file: {
  user: string;
  tenantId?: string;
}) => Promise<number | undefined>;

interface PurgeDependencies {
  retryTrashedFile: (
    file: TrashRecord,
    untouched?: boolean,
    refusedAt?: Date | null,
  ) => Promise<void>;
  postponeTrashedFileForGrace?: (file: TrashRecord, graceUntil: Date) => Promise<boolean>;
  ragEnabled?: boolean;
  claimTrashedFile: (
    now: Date,
    target?: Target,
    leaseHours?: number,
    batch?: {
      limit: number;
      additional: TrashRecord[];
      retentionDays?: number | RetentionDaysResolver;
      verifyIntact?: VerifyIntact;
    },
  ) => Promise<TrashRecord | null>;
  processDeleteRequest: (params: {
    req: ReturnType<typeof createExpiredFileSweepRequest>;
    files: TrashRecord[];
  }) => Promise<{
    deletedFileIds: string[];
    failedFileIds: string[];
    /** Failed files of which nothing was removed. */
    intactFileIds?: string[];
    /** Failed files this server is not set up to delete. */
    blockedFileIds?: string[];
  }>;
  hasStoredFile?: (
    req: ReturnType<typeof createExpiredFileSweepRequest> | TrashRequest,
    file: TrashRecord,
    options?: { signal?: AbortSignal },
  ) => Promise<boolean>;
}

async function removeClaimedFile(
  deps: PurgeDependencies,
  file: TrashRecord,
  appConfig?: AppConfig,
  resolveConfig?: () => Promise<AppConfig | undefined>,
  grace?: { now: Date; onPostponed: (until: Date) => void },
): Promise<'removed' | 'postponed' | 'blocked' | 'failed'> {
  let untouched = false;
  let blocked = false;
  let started = false;
  try {
    const config = resolveConfig ? await resolveConfig() : appConfig;
    const graceUntil =
      grace && deps.postponeTrashedFileForGrace && file.cleanupRefused
        ? getCleanupGraceDeadline(file, config, deps.ragEnabled, grace.now.getTime())
        : null;
    if (graceUntil) {
      if (await deps.postponeTrashedFileForGrace!(file, graceUntil)) grace!.onPostponed(graceUntil);
      return 'postponed';
    }
    const req = createExpiredFileSweepRequest({ appConfig: config, file, userId: file.user });
    started = true;
    const result = await deps.processDeleteRequest({ req, files: [file] });
    if (
      result.deletedFileIds.includes(file.file_id) &&
      !result.failedFileIds.includes(file.file_id)
    )
      return 'removed';
    untouched = result.intactFileIds?.includes(file.file_id) === true;
    blocked = result.blockedFileIds?.includes(file.file_id) === true;
  } catch (error) {
    // Before processDeleteRequest runs (or for text rows), no external copy has been removed.
    await deps.retryTrashedFile(
      file,
      !started || file.source === FileSources.text,
      ...(started ? ([null] as const) : []),
    );
    throw error;
  }
  const mark = blocked ? grace?.now : null;
  await deps.retryTrashedFile(file, untouched, ...(mark === undefined ? [] : [mark]));
  return blocked ? 'blocked' : 'failed';
}

interface TrashDependencies extends PurgeDependencies {
  listTrashedFiles: (scope: ListTrashedFilesOptions) => Promise<TrashPage>;
  trashFile: (
    target: Target,
    now: Date,
    purgeAfter: Date,
    settledBefore?: Date,
  ) => Promise<boolean>;
  restoreFile: (
    target: Target,
    now: Date,
    options?: { leaseHours?: number; retentionDays?: number; verifyIntact?: VerifyIntact },
  ) => Promise<boolean>;
  getClaimedFiles?: FileLockDeps['getClaimedFiles'];
}

/** Moves each file to Trash under the configured retention and write concurrency. */
export function trashFiles(
  trashFile: TrashDependencies['trashFile'],
  scope: Scope,
  fileIds: string[],
  config?: AppConfig,
  now: Date = new Date(),
): Promise<PromiseSettledResult<boolean>[]> {
  const deadline = new Date(now.getTime() + (config?.fileTrashRetentionDays ?? 30) * 86_400_000);
  const settledBefore = getSearchSettledBefore(config?.fileConfig?.vectorUploadSettleHours, now);
  const limit = createConcurrencyLimiter(config?.fileTrashWriteConcurrency ?? 4);
  return Promise.allSettled(
    fileIds.map((fileId) =>
      limit(() => trashFile({ ...scope, fileId }, now, deadline, settledBefore)),
    ),
  );
}

export interface UnusedFileDeps {
  /** The ids among these that anything still references. */
  getUsedFileIds: (fileIds: string[], tenantId?: string | null) => Promise<string[]>;
  trashFile: TrashDependencies['trashFile'];
}

/**
 * Moves to Trash the files among `fileIds` that nothing references any more, and returns the ids
 * that moved. Call it once whatever carried them is gone, so its own references do not count. A
 * failed lookup rejects before any file moves; a file that does not move stays in the library and
 * is only logged.
 */
export async function trashUnusedFiles(
  fileIds: string[],
  scope: Scope,
  deps: UnusedFileDeps,
  config?: AppConfig,
): Promise<string[]> {
  if (fileIds.length === 0) return [];
  const used = new Set(await deps.getUsedFileIds(fileIds, scope.tenantId));
  const unused = fileIds.filter((fileId) => !used.has(fileId));
  if (unused.length === 0) return [];
  const results = await trashFiles(deps.trashFile, scope, unused, config);
  const trashed: string[] = [];
  const kept: string[] = [];
  for (const [index, fileId] of unused.entries()) {
    const result = results[index];
    if (result.status === 'fulfilled' && result.value) {
      trashed.push(fileId);
    } else {
      kept.push(fileId);
    }
  }
  if (kept.length > 0) {
    logger.warn('[files/trash] Some unused files could not be moved to Trash', { fileIds: kept });
  }
  return trashed;
}

type Handler = (req: TrashRequest, res: Response) => Promise<void>;
export function createTrashHandlers(
  deps: TrashDependencies,
): Record<'list' | 'trash' | 'restore' | 'purge', Handler> {
  function change(restore: boolean) {
    return async (req: TrashRequest, res: Response) => {
      if (!req.user?.id) {
        return void res.sendStatus(401);
      }
      const scope = { userId: req.user.id, tenantId: req.user.tenantId };
      const single = req.params.fileId != null;
      const input = single ? [req.params.fileId] : req.body?.fileIds;
      if (
        !Array.isArray(input) ||
        !input.length ||
        !input.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 512)
      ) {
        return void res.sendStatus(400);
      }
      const maxFiles = req.config?.fileTrashBatchSize ?? 100;
      if (input.length > maxFiles) {
        return void res.status(413).json({ maxFiles });
      }
      const now = new Date();
      const changed: string[] = [];
      const failed: string[] = [];
      try {
        const ids = [...new Set<string>(input)];
        const limit = createConcurrencyLimiter(req.config?.fileTrashWriteConcurrency ?? 4);
        const restoreOptions = {
          leaseHours: req.config?.fileTrashPurgeLeaseHours,
          retentionDays: req.config?.fileTrashRetentionDays,
          ...(deps.hasStoredFile && {
            verifyIntact: (file: TrashRecord, options?: { signal?: AbortSignal }) =>
              deps.hasStoredFile!(req, file, options),
          }),
        };
        const results = restore
          ? await Promise.allSettled(
              ids.map((fileId) =>
                limit(() => deps.restoreFile({ ...scope, fileId }, now, restoreOptions)),
              ),
            )
          : await trashFiles(deps.trashFile, scope, ids, req.config, now);
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') {
            if (single) throw result.reason;
            logger.error('[files/trash] Could not change file trash state');
          }
          (result.status === 'fulfilled' && result.value ? changed : failed).push(ids[index]);
        }
        if (single) return void res.sendStatus(changed.length ? 204 : 404);
        const lockedFiles =
          restore || !deps.getClaimedFiles
            ? []
            : await findFileLocks(
                {
                  ...scope,
                  fileIds: failed,
                  settleHours: req.config?.fileConfig?.vectorUploadSettleHours,
                },
                { getClaimedFiles: deps.getClaimedFiles, logger },
                now,
              );
        return void res.json({
          changed,
          failed,
          ...(lockedFiles.length > 0 && { lockedFiles }),
        });
      } catch {
        logger.error('[files/trash] Could not change file trash state');
        return void res.sendStatus(500);
      }
    };
  }

  async function list(req: TrashRequest, res: Response) {
    if (!req.user?.id) {
      return void res.sendStatus(401);
    }
    const { cursor, search, sortOrder, limit, paged } = req.query;
    if (
      paged !== undefined &&
      paged !== 'true' &&
      paged !== '1' &&
      paged !== 'false' &&
      paged !== '0'
    ) {
      return void res.sendStatus(400);
    }
    const resolvedSortOrder: FileListSortOrder =
      sortOrder === undefined ? 'desc' : (sortOrder as FileListSortOrder);
    if (
      typeof resolvedSortOrder !== 'string' ||
      !(SORT_ORDERS as readonly string[]).includes(resolvedSortOrder)
    ) {
      return void res.sendStatus(400);
    }
    const maxSearchLength = resolveMaxSearchLength(req.config?.fileSearchMaxLength);
    if (search !== undefined && (typeof search !== 'string' || search.length > maxSearchLength)) {
      return void res.sendStatus(400);
    }
    const maxLimit = resolveMaxLimit(req.config?.fileListLimit);
    const resolvedLimit = parseStrictLimit(limit, maxLimit);
    if (resolvedLimit == null) {
      return void res.sendStatus(400);
    }
    let cleanCursor: string | undefined;
    let isLegacyCursor = false;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length === 0) {
        return void res.sendStatus(400);
      }
      isLegacyCursor = /^\d{1,15}\.[0-9a-f]{24}$/.test(cursor);
      try {
        decodeFileCursor(cursor, {
          sortBy: 'trashedAt',
          sortOrder: resolvedSortOrder,
          allowLegacyTimestamp: true,
        });
        cleanCursor = cursor;
      } catch {
        return void res.sendStatus(400);
      }
    }
    // Preserve legacy timestamp.objectId cursor emission for unnegotiated requests during
    // rolling deployments so older replicas never reject cursors emitted by newer replicas.
    const wantsOpaqueCursor =
      paged === 'true' ||
      paged === '1' ||
      sortOrder !== undefined ||
      search !== undefined ||
      limit !== undefined ||
      (cleanCursor !== undefined && !isLegacyCursor);
    try {
      return void res.json(
        await deps.listTrashedFiles({
          userId: req.user.id,
          tenantId: req.user.tenantId,
          limit: resolvedLimit,
          includeTotal: true,
          leaseHours: req.config?.fileTrashPurgeLeaseHours,
          verifyConcurrency: req.config?.fileTrashWriteConcurrency,
          ...(req.config?.fileTrashRetentionDays != null && {
            retentionDays: req.config.fileTrashRetentionDays,
          }),
          ...(deps.hasStoredFile && {
            verifyIntact: (file, options) => deps.hasStoredFile!(req, file, options),
          }),
          cursorFormat: wantsOpaqueCursor ? 'opaque' : 'legacy',
          ...(resolvedSortOrder !== 'desc' && { sortOrder: resolvedSortOrder }),
          ...(typeof search === 'string' && search.length > 0 && { search }),
          ...(cleanCursor && { cursor: cleanCursor }),
        }),
      );
    } catch (error) {
      if (error instanceof InvalidFileCursorError) {
        return void res.sendStatus(400);
      }
      logger.error('[files/trash] Could not list trashed files');
      return void res.sendStatus(500);
    }
  }

  async function purge(req: TrashRequest, res: Response) {
    if (!req.user?.id) {
      return void res.sendStatus(401);
    }
    if (typeof req.params.fileId !== 'string' || !req.params.fileId) {
      return void res.sendStatus(400);
    }
    try {
      const file = await deps.claimTrashedFile(
        new Date(),
        {
          userId: req.user.id,
          tenantId: req.user.tenantId,
          fileId: req.params.fileId,
        },
        req.config?.fileTrashPurgeLeaseHours,
      );
      if (!file) return void res.sendStatus(404);
      const outcome = await removeClaimedFile(deps, file, req.config);
      if (outcome === 'removed') return void res.sendStatus(204);
      if (outcome === 'failed') return void res.sendStatus(503);
      const failure: TrashPurgeFailure = { code: 'FILE_CLEANUP_BLOCKED' };
      return void res.status(503).json(failure);
    } catch {
      logger.error('[files/trash] Could not purge file');
      return void res.sendStatus(500);
    }
  }

  return { list, purge, trash: change(false), restore: change(true) };
}

export function startFileSweeps(
  options: ExpiredFileSweepOptions | undefined = {},
  deps: Parameters<typeof startExpiredFileSweep>[1] &
    PurgeDependencies & {
      getUserById?: SweepUserLookup;
      getCleanupGraceSummary?: (
        now: Date,
      ) => Promise<{ count: number; earliestAt?: Date; latestAt?: Date }>;
    },
): FileSweepHandle {
  let handles: FileSweepHandle[] = [];
  let stopPromise: Promise<void> | undefined;
  const boot = () => {
    if (!stopPromise && !deps.isShuttingDown?.()) {
      handles = [startTrashPurge(options, deps), startExpiredFileSweep(options, deps)];
    }
  };
  const ready =
    deps.getCleanupGraceSummary && !deps.isShuttingDown?.()
      ? deps
          .runAsSystem(async () => {
            if (stopPromise || deps.isShuttingDown?.() || !(await deps.isLeader())) return;
            const { count, earliestAt, latestAt } = await deps.getCleanupGraceSummary!(new Date());
            if (count > 0 && earliestAt && latestAt) {
              deps.logger.warn(formatCleanupGraceWarning(count, earliestAt, 'waiting', latestAt));
            }
          })
          .catch((err) =>
            deps.logger.error('[files/cleanup] Could not check waiting grace files:', err),
          )
          .finally(boot)
      : (boot(), undefined);
  const drain = () => Promise.all(handles.map((handle) => handle.stop())).then(() => undefined);
  return {
    stop: () => (stopPromise ??= ready ? ready.then(drain) : drain()),
  };
}

export function startTrashPurge(
  options: { appConfig?: AppConfig; loadAppConfig?: SweepConfigLoader },
  deps: PurgeDependencies & {
    runAsSystem: (work: () => Promise<void>) => Promise<void>;
    getUserById?: SweepUserLookup;
    isShuttingDown?: () => boolean;
  },
): FileSweepHandle {
  const isShuttingDown = deps.isShuttingDown ?? (() => false);
  if (isShuttingDown()) {
    return { stop: async () => {} };
  }
  let stopped = false;
  let active: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  function run() {
    if (stopped || isShuttingDown() || active != null) return;
    const pass = (async () => {
      const graceLog = createCleanupGraceLog((msg) => logger.warn(msg));
      try {
        await deps.runAsSystem(async () => {
          const now = new Date();
          const grace = { now, onPostponed: graceLog.record };
          const limit = options.appConfig?.fileTrashWriteConcurrency ?? 4;
          const resolveOwnerConfig = createOwnerConfigResolver({
            appConfig: options.appConfig,
            loadAppConfig: options.loadAppConfig,
            getUserById: deps.getUserById,
          });
          const remove = async (file: TrashRecord) => {
            try {
              const outcome = await runInOwnerTenant(file, () =>
                removeClaimedFile(
                  deps,
                  file,
                  options.appConfig,
                  () => resolveOwnerConfig(file),
                  grace,
                ),
              );
              if (outcome !== 'removed' && outcome !== 'postponed') {
                logger.warn('[files/trash] Provider cleanup incomplete; retry on next purge');
              }
            } catch {
              logger.error('[files/trash] Provider cleanup failed; retry on next purge');
            }
          };
          const verifyIntact: VerifyIntact | undefined = deps.hasStoredFile
            ? (file, verifyOptions) =>
                runInOwnerTenant(file, async () => {
                  const config = await resolveOwnerConfig(file);
                  return deps.hasStoredFile!(
                    createExpiredFileSweepRequest({ appConfig: config, file, userId: file.user }),
                    file,
                    verifyOptions,
                  );
                })
            : undefined;
          const retentionDays: number | RetentionDaysResolver | undefined = options.loadAppConfig
            ? async (file) => (await resolveOwnerConfig(file))?.fileTrashRetentionDays
            : options.appConfig?.fileTrashRetentionDays;
          for (;;) {
            if (stopped || isShuttingDown()) return;
            const additional: TrashRecord[] = [];
            const file = await deps.claimTrashedFile(
              now,
              undefined,
              options.appConfig?.fileTrashPurgeLeaseHours,
              {
                limit,
                additional,
                retentionDays,
                ...(verifyIntact && { verifyIntact }),
              },
            );
            if (!file) return;
            await Promise.all([file, ...additional].map(remove));
          }
        });
      } catch {
        logger.error('[files/trash] Scheduled purge failed');
      } finally {
        graceLog.flush();
        active = undefined;
      }
    })();
    active = pass;
  }
  run();
  const hours = options.appConfig?.fileTrashPurgeIntervalHours ?? 24;
  timer = setInterval(run, hours * 60 * 60 * 1000);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      if (timer != null) {
        clearInterval(timer);
        timer = undefined;
      }
      await active;
    },
  };
}

/** Legacy code downloads can be served without a File record. Check the actual storage
 * route, not the public database file ID, before forwarding the user-scoped request. */
export function checkTrashedCodeOutput(
  isTrashedFilePath: (userId: string, paths: string[]) => Promise<boolean>,
): (req: TrashRequest, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    if (!req.user?.id) {
      res.sendStatus(401);
      return;
    }
    const { session_id, fileId } = req.params;
    if (
      ![session_id, fileId].every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id))
    ) {
      res.sendStatus(400);
      return;
    }
    const path = `/api/files/code/download/${session_id}/${fileId}`;
    const query = new URLSearchParams();
    if (req.query.execution_profile === 'stateful') {
      query.set('execution_profile', 'stateful');
      if (typeof req.query.execution_route_key === 'string') {
        query.set('execution_route_key', req.query.execution_route_key);
      }
    }
    const suffix = query.size ? '?' + query.toString() : '';
    try {
      if (await isTrashedFilePath(req.user.id, [path + suffix, getBasePath() + path + suffix])) {
        res.sendStatus(404);
        return;
      }
      next();
    } catch {
      logger.error('[files/trash] Could not verify code output availability');
      res.sendStatus(500);
    }
  };
}
