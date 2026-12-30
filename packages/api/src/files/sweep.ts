import { SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { CleanupFile } from './eligibility';
import { createCleanupGraceLog, getCleanupGraceDeadline } from './eligibility';
import { getSafeErrorMetadata } from '../utils/errors';

const DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_FILE_RETENTION_MAX_ATTEMPTS = 10;
const MIN_FILE_RETENTION_RETRY_BASE_MS = 60 * 1000;
const FILE_RETENTION_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
const FILE_RETENTION_PARK_MS = 30 * 24 * 60 * 60 * 1000;

type ExpiredFile = CleanupFile & {
  _id?: unknown;
  file_id: string;
  user?: string | { toString?: () => string };
  tenantId?: string;
  expiredAt?: Date | null;
  deletionAttempts?: number;
  cleanupRefusedAt?: Date | null;
};

type SweepRequest = {
  baseUrl: string;
  originalUrl: string;
  path: string;
  method: string;
  headers: Record<string, unknown>;
  query: Record<string, unknown>;
  params: Record<string, unknown>;
  config?: AppConfig;
  user: {
    id: string;
    tenantId?: string;
  };
};

type SweepLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string, error?: unknown) => void;
};

export type SweepConfigLoader = (options?: {
  userId?: string;
  role?: string;
  idOnTheSource?: string | null;
  tenantId?: string;
  failClosed?: boolean;
}) => Promise<AppConfig | undefined>;

export type SweepUserLookup = (
  userId: string,
) => Promise<{ role?: string | null; idOnTheSource?: string | null } | null>;

type SweepDependencies = {
  getExpiredFiles: (limit: number) => Promise<ExpiredFile[] | null | undefined>;
  processDeleteRequest: (params: {
    req: SweepRequest;
    files: ExpiredFile[];
  }) => Promise<{ deletedFileIds: string[]; failedFileIds: string[]; blockedFileIds?: string[] }>;
  incrementFileDeletionAttempts: (file_id: string) => Promise<number>;
  deferExpiredFile: (
    file_id: string,
    deletionRetryAt: Date,
    options?: { refusedAt?: Date | null },
  ) => Promise<void>;
  postponeExpiredFileForGrace?: (file: ExpiredFile, graceUntil: Date) => Promise<boolean>;
  ragEnabled?: boolean;
  /** Releases the files a permanent holder was keeping once none is left; a bounded pass of `limit`. */
  releaseHeldFiles?: (limit: number) => Promise<{ examined: number; released: number }>;
  getUserById?: SweepUserLookup;
  isShuttingDown?: () => boolean;
  logger: SweepLogger;
};

type StartSweepDependencies = {
  sweepExpiredFiles: (options?: ExpiredFileSweepOptions) => Promise<ExpiredFileSweepResult>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  isLeader: () => Promise<boolean>;
  isShuttingDown?: () => boolean;
  logger: SweepLogger;
};

export type ExpiredFileSweepOptions = {
  appConfig?: AppConfig;
  limit?: number;
  loadAppConfig?: SweepConfigLoader;
};

export type ExpiredFileSweepResult = {
  scanned: number;
  deleted: number;
  failed: number;
};

export type FileSweepHandle = {
  stop: () => Promise<void>;
};

export function getFileRetentionSweepInterval(
  interval: string | undefined = process.env.FILE_RETENTION_SWEEP_INTERVAL_MS,
): number {
  if (interval == null || interval.trim() === '') {
    return DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS;
  }

  const value = Number(interval);
  if (!Number.isFinite(value) || value < 0 || (value > 0 && value < 1)) {
    return DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS;
  }
  return value;
}

/**
 * Consecutive failures after which a file is parked rather than retried on
 * the ordinary ladder.
 *
 * Lower it when working through a large backlog: every attempt costs a slot
 * in the bounded batch, so N stranded files take N × this many passes to
 * settle before the queue frees up for files expiring behind them.
 */
export function getFileRetentionMaxAttempts(
  maxAttempts: string | undefined = process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS,
): number {
  if (maxAttempts == null || maxAttempts.trim() === '') {
    return DEFAULT_FILE_RETENTION_MAX_ATTEMPTS;
  }

  const value = Number(maxAttempts);
  if (!Number.isInteger(value) || value < 1) {
    return DEFAULT_FILE_RETENTION_MAX_ATTEMPTS;
  }
  return value;
}

/**
 * Backoff before the next attempt, doubling from one sweep interval up to a
 * day. `attempts` is the file's failure count including the one just
 * recorded, so the first retry lands on the following sweep.
 *
 * A file that exhausts `maxAttempts` is parked for a month instead. Parking
 * rather than excluding is what keeps this safe against record reuse: a
 * code-output row is repurposed for a repeated `(filename, conversationId)`
 * and keeps fields it was not asked to change, so state that survived into
 * a new lifecycle would strand a different object than the one it was
 * recorded against. A deadline can only delay that object; a flag would
 * lose it.
 *
 * The base tracks the configured interval so the schedule stays meaningful
 * at any cadence — a fixed hour would be inert for the first three attempts
 * of a six-hour sweep, and would skip twelve passes of a five-minute one.
 * The floor keeps a pathologically short interval from spending the whole
 * budget on a transient outage.
 */
export function getExpiredFileRetryDelay(attempts: number, maxAttempts: number): number {
  if (attempts >= maxAttempts) {
    return FILE_RETENTION_PARK_MS;
  }

  const interval = getFileRetentionSweepInterval();
  const base = Math.max(
    interval > 0 ? interval : DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS,
    MIN_FILE_RETENTION_RETRY_BASE_MS,
  );
  const exponent = Math.max(0, attempts - 1);
  return Math.min(base * 2 ** exponent, FILE_RETENTION_RETRY_MAX_MS);
}

function normalizeTenantId(tenantId?: string | null): string | undefined {
  return tenantId && tenantId !== SYSTEM_TENANT_ID ? tenantId : undefined;
}

/** Runs work in the file owner's tenant scope, keeping system scope for tenantless records. */
export function runInOwnerTenant<T>(
  owner: { user: string; tenantId?: string | null },
  fn: () => Promise<T>,
): Promise<T> {
  const tenantId = normalizeTenantId(owner.tenantId);
  return tenantStorage.run(
    { userId: owner.user, tenantId: tenantId ?? SYSTEM_TENANT_ID },
    async () => await fn(),
  );
}

function getConfigRetryDelay(now: number, expiredAt?: Date | string | null): number {
  const interval = getFileRetentionSweepInterval();
  const base = Math.max(
    interval > 0 ? interval : DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS,
    MIN_FILE_RETENTION_RETRY_BASE_MS,
  );
  let expiredMs = Number.NaN;
  if (expiredAt instanceof Date) {
    expiredMs = expiredAt.getTime();
  } else if (typeof expiredAt === 'string') {
    expiredMs = Date.parse(expiredAt);
  }
  const overdue = Number.isFinite(expiredMs) ? Math.max(0, now - expiredMs) : 0;
  const maxDelay = base >= FILE_RETENTION_RETRY_MAX_MS ? base * 2 : FILE_RETENTION_RETRY_MAX_MS;
  return Math.min(Math.max(base * 2, overdue), maxDelay);
}

export function createExpiredFileSweepRequest({
  appConfig,
  file,
  userId,
}: {
  appConfig?: AppConfig;
  file: ExpiredFile;
  userId: string;
}): SweepRequest {
  return {
    baseUrl: '/api/files',
    originalUrl: '/api/files',
    path: '/files',
    method: 'DELETE',
    headers: {},
    query: {},
    params: {},
    config: appConfig,
    user: {
      id: userId,
      tenantId: file.tenantId,
    },
  };
}

/** Resolves and memoizes each file owner's merged config for one sweep pass, failing closed. */
export function createOwnerConfigResolver({
  appConfig,
  loadAppConfig,
  getUserById,
}: {
  appConfig?: AppConfig;
  loadAppConfig?: SweepConfigLoader;
  getUserById?: SweepUserLookup;
}): (owner: { user: string; tenantId?: string }) => Promise<AppConfig | undefined> {
  if (!loadAppConfig) {
    return () => Promise.resolve(appConfig);
  }
  const configs = new Map<string, Promise<AppConfig>>();
  return (owner) => {
    const tenantId = normalizeTenantId(owner.tenantId);
    const key = `${tenantId ?? ''}\0${owner.user}`;
    let pending = configs.get(key);
    if (!pending) {
      pending = runInOwnerTenant({ user: owner.user, tenantId }, async () => {
        const user = getUserById ? await getUserById(owner.user) : null;
        const resolved = await loadAppConfig({
          userId: owner.user,
          role: user?.role || undefined,
          idOnTheSource: user ? (user.idOnTheSource ?? null) : undefined,
          tenantId,
          failClosed: true,
        });
        if (!resolved) {
          throw new Error('App configuration could not be loaded');
        }
        return resolved;
      });
      pending.catch(() => undefined);
      configs.set(key, pending);
    }
    return pending;
  };
}

export async function sweepExpiredFiles(
  { appConfig, limit = 100, loadAppConfig }: ExpiredFileSweepOptions | undefined = {},
  {
    getExpiredFiles,
    processDeleteRequest,
    incrementFileDeletionAttempts,
    deferExpiredFile,
    postponeExpiredFileForGrace,
    ragEnabled,
    releaseHeldFiles,
    getUserById,
    isShuttingDown = () => false,
    logger,
  }: SweepDependencies,
): Promise<ExpiredFileSweepResult> {
  const maxAttempts = getFileRetentionMaxAttempts();
  /* Deadlines are anchored here rather than at the moment of failure. The
   * interval timer is armed before the sweep runs, so a deadline measured
   * after the deletion I/O lands just past the next scheduled pass and the
   * file waits a whole extra interval. */
  const sweepStartedAt = Date.now();
  /* Releasing the files a departed permanent holder was keeping comes first, so
   * one whose deadline has passed leaves in this pass rather than the next.
   * A failure here must not hold back deletions that are already due. */
  if (releaseHeldFiles) {
    try {
      const { released } = await releaseHeldFiles(limit);
      if (released > 0) {
        logger.info(
          `[sweepExpiredFiles] Released ${released} files kept by a permanent holder that is gone`,
        );
      }
    } catch (error) {
      logger.error('[sweepExpiredFiles] Error releasing files kept by a permanent holder:', error);
    }
  }
  const files = (await getExpiredFiles(limit)) ?? [];
  const resolveOwnerConfig = createOwnerConfigResolver({
    appConfig,
    loadAppConfig,
    getUserById,
  });
  let deleted = 0;
  let failed = 0;
  const graceLog = createCleanupGraceLog((msg) => logger.warn(msg));

  /* Every failure has to be recorded, not just counted: an unrecorded one
   * leaves the file at the head of the next `expiredAt`-ordered batch, and
   * a file that can never be deleted then crowds out every file that
   * expired after it for the life of the deployment. */
  const recordFailure = async (file: ExpiredFile, refusedAt?: Date | null): Promise<void> => {
    failed++;
    let attempts: number;
    try {
      /* The attempt number comes from the increment rather than from the
       * snapshot this batch queried, so two nodes sweeping the same file
       * each get a distinct one. */
      attempts = await incrementFileDeletionAttempts(file.file_id);
    } catch (error) {
      logger.error(
        `[sweepExpiredFiles] Error recording failed deletion of expired file ${file.file_id}:`,
        error,
      );
      return;
    }

    /* Exactly the attempt that lands on the cap reports it — `>=` would
     * have every later node past the threshold repeat the notice once per
     * replica, per file. */
    if (attempts === maxAttempts) {
      logger.error(
        `[sweepExpiredFiles] Parking expired file ${file.file_id} after ${attempts} failed deletions. Its backing storage was not removed and the record is kept, so the reference survives for reconciliation; the sweep will try again in about a month rather than on every pass.`,
      );
    }

    try {
      const retryAt = new Date(sweepStartedAt + getExpiredFileRetryDelay(attempts, maxAttempts));
      await deferExpiredFile(
        file.file_id,
        retryAt,
        ...(refusedAt === undefined ? [] : [{ refusedAt }]),
      );
    } catch (error) {
      logger.error(`[sweepExpiredFiles] Error deferring expired file ${file.file_id}:`, error);
    }
  };

  const isRefused = ({ storageOperations: ops, cleanupRefusedAt, deletionAttempts }: ExpiredFile) =>
    !ops?.deleting &&
    !ops?.deletionPending &&
    !ops?.deletionComplete &&
    !ops?.deletionReceipt &&
    (cleanupRefusedAt instanceof Date ||
      (cleanupRefusedAt === undefined && (deletionAttempts ?? 0) >= 1));

  for (const file of files) {
    if (isShuttingDown()) {
      break;
    }
    const userId = typeof file.user === 'string' ? file.user : file.user?.toString?.();
    if (!userId) {
      logger.warn(`[sweepExpiredFiles] Skipping expired file without user: ${file.file_id}`);
      await recordFailure(file);
      continue;
    }

    const tenantId = normalizeTenantId(file.tenantId);
    let ownerConfig: AppConfig | undefined;
    try {
      ownerConfig = await resolveOwnerConfig({ user: userId, tenantId });
    } catch (error) {
      failed++;
      logger.error(
        `[sweepExpiredFiles] Could not load configuration for expired file ${file.file_id}; retrying on a later pass:`,
        getSafeErrorMetadata(error),
      );
      try {
        await deferExpiredFile(
          file.file_id,
          new Date(sweepStartedAt + getConfigRetryDelay(sweepStartedAt, file.expiredAt)),
        );
      } catch (deferError) {
        logger.error(
          `[sweepExpiredFiles] Error deferring expired file ${file.file_id}:`,
          deferError,
        );
      }
      continue;
    }

    let started = false;
    try {
      const graceUntil =
        postponeExpiredFileForGrace && isRefused(file)
          ? getCleanupGraceDeadline(file, ownerConfig, ragEnabled, sweepStartedAt)
          : null;
      if (graceUntil) {
        try {
          if (await postponeExpiredFileForGrace!(file, graceUntil)) graceLog.record(graceUntil);
        } catch (error) {
          logger.error(`[sweepExpiredFiles] Error postponing expired file ${file.file_id}:`, error);
        }
        continue;
      }

      const req = createExpiredFileSweepRequest({ appConfig: ownerConfig, file, userId });
      started = true;
      const { deletedFileIds, failedFileIds, blockedFileIds } = await runInOwnerTenant(
        { user: userId, tenantId },
        () => processDeleteRequest({ req, files: [file] }),
      );
      if (failedFileIds.includes(file.file_id)) {
        await recordFailure(
          file,
          blockedFileIds?.includes(file.file_id) === true ? new Date(sweepStartedAt) : null,
        );
        continue;
      }

      if (deletedFileIds.includes(file.file_id)) {
        deleted++;
      } else {
        logger.error(
          `[sweepExpiredFiles] Delete request finished without resolving expired file ${file.file_id}`,
        );
        await recordFailure(file, null);
      }
    } catch (error) {
      logger.error(`[sweepExpiredFiles] Error deleting expired file ${file.file_id}:`, error);
      await recordFailure(file, started ? null : undefined);
    }
  }

  graceLog.flush();

  if (deleted > 0 || failed > 0) {
    logger.info(
      `[sweepExpiredFiles] Processed ${files.length} expired files: ${deleted} deleted, ${failed} failed`,
    );
  }

  return { scanned: files.length, deleted, failed };
}

/** Joins configuration readiness with distributed or primary-assigned ownership. */
export function createClusteredFileSweep(
  distributed: boolean,
  start: (options: ExpiredFileSweepOptions) => FileSweepHandle | null | void,
  isShuttingDown: () => boolean = () => false,
): {
  configure: (options: ExpiredFileSweepOptions) => void;
  assign: () => void;
  stop: () => Promise<void>;
} {
  let eligible = distributed;
  let started = false;
  let stopped = false;
  let options: ExpiredFileSweepOptions | undefined;
  let handle: FileSweepHandle | undefined;
  let stopPromise: Promise<void> | undefined;
  const maybeStart = () => {
    if (stopped || isShuttingDown() || !eligible || started || options == null) return;
    started = true;
    handle = start(options) ?? undefined;
  };
  return {
    configure: (value) => {
      options = value;
      maybeStart();
    },
    assign: () => {
      eligible = true;
      maybeStart();
    },
    stop: () => {
      stopped = true;
      if (stopPromise == null) {
        const current = handle;
        stopPromise = current ? Promise.resolve(current.stop()) : Promise.resolve();
      }
      return stopPromise;
    },
  };
}

export function startExpiredFileSweep(
  options: ExpiredFileSweepOptions | undefined = {},
  {
    sweepExpiredFiles,
    runAsSystem,
    isLeader,
    isShuttingDown = () => false,
    logger,
  }: StartSweepDependencies,
): FileSweepHandle {
  const intervalMs = getFileRetentionSweepInterval();
  if (intervalMs === 0) {
    logger.info('[sweepExpiredFiles] Disabled by FILE_RETENTION_SWEEP_INTERVAL_MS=0');
    return { stop: async () => {} };
  }
  if (isShuttingDown()) {
    return { stop: async () => {} };
  }

  let stopped = false;
  let active: Promise<void> | undefined;
  let interval: NodeJS.Timeout | undefined;
  const runSweep = () => {
    if (stopped || isShuttingDown() || active != null) {
      return;
    }

    const pass = (async () => {
      try {
        if (!(await isLeader())) {
          return;
        }
        if (stopped || isShuttingDown()) {
          return;
        }
        await runAsSystem(() => sweepExpiredFiles(options));
      } catch (error) {
        logger.error('[sweepExpiredFiles] Background sweep failed:', error);
      } finally {
        active = undefined;
      }
    })();
    active = pass;
  };

  runSweep();
  interval = setInterval(runSweep, intervalMs);
  interval.unref?.();
  return {
    stop: async () => {
      stopped = true;
      if (interval != null) {
        clearInterval(interval);
        interval = undefined;
      }
      await active;
    },
  };
}
