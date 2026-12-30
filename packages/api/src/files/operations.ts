import { randomUUID } from 'node:crypto';
import type {
  FileStorageMethods,
  FileStorageClaim,
  FileStorageScope,
  FileStorageDeleteClaim,
  FileProvisionCommit,
  FileSearchUpload,
} from '@librechat/data-schemas';

import { FileCleanupRefusedError } from './eligibility';
import { RagEmbeddingError } from './rag/errors';

export type FileStorageUploadObserver = (outcome?: 'rejected') => void;

export type RawProvisionStorage = Pick<
  FileStorageMethods,
  'acquireFileProvision' | 'releaseFileProvision' | 'commitFileProvision'
> &
  /** Without it, an answered search upload counts as finished only once it is old enough. */
  Partial<Pick<FileStorageMethods, 'settleFileProvision'>>;
export type FileProvisionStorage = RawProvisionStorage & { recovery: FileProvisionRecovery };
export type FileDeleteStorage = FileProvisionStorage &
  Pick<FileStorageMethods, 'acquireFileDeletion' | 'releaseFileDeletion'> &
  Partial<Pick<FileStorageMethods, 'renewFileDeletion'>>;

type StorageIdentity = {
  file_id: string;
  user?: { toString(): string };
  tenantId?: string | null;
};

export type FileProvisionResult<T> = {
  value: T;
  commit: Omit<FileProvisionCommit, 'claim'>;
};

type ProvisionRun<T> = {
  file: StorageIdentity;
  userId: string;
  storage: RawProvisionStorage;
  destination: string;
  /** Every upload lands in a new remote location (a Code API upload opens its own session), so
   *  one whose outcome is unknown can neither overwrite nor be overwritten by a later upload. */
  uniqueRemote?: boolean;
  /** Set for a search upload. Its claim records where the vectors go, so that deleting the file
   *  can remove them and release the claim even when the upload's outcome stays unknown. */
  search?: { namespace: string };
  upload: (
    claim: FileStorageClaim,
    onUploadStart: FileStorageUploadObserver,
  ) => Promise<FileProvisionResult<T>>;
};

/** Finished search uploads whose outcome is unknown. Their vectors must be deleted first. */
export type StuckSearchUploads = {
  namespaces: string[];
  release: () => Promise<void>;
};

type DeletionRun<T> = {
  file: StorageIdentity & Pick<FileStorageDeleteClaim, 'updatedAt' | 'expiredAt' | 'purgeClaim'>;
  userId: string;
  storage: FileDeleteStorage;
  unverifiedCodeRef?: true;
  onClaim?: (token: string, updatedAt?: Date) => void;
  /** Store confirmation for backends whose missing objects do not prove deletion. */
  rememberCompletion?: boolean;
  /** Search uploads without an answer count as finished when they started before this. */
  searchSettledBefore?: Date;
  operation: (
    primaryDeleted: (confirmed?: boolean) => void,
    onOutcomeUnknown: () => void,
    complete?: true,
    stuckSearch?: StuckSearchUploads,
  ) => Promise<T>;
};

type DeletionEntry = {
  claim: FileStorageDeleteClaim;
  phase: 'acquire' | 'operation' | 'release';
  active: boolean;
  retainDeletion: boolean;
  intactAt?: Date;
  restoreIntactAt?: Date;
  resumed: boolean;
  primaryConfirmed: boolean;
  updatedAt?: Date;
  complete?: true;
  uncertain: boolean;
  hasResult: boolean;
  value?: unknown;
};

export interface FileProvisionRecovery {
  delete<T>(options: DeletionRun<T>): Promise<T>;
  run<T>(options: ProvisionRun<T>): Promise<T>;
  recover(scope: FileStorageScope, storage: RawProvisionStorage): Promise<void>;
}

/** The remote copy exists but its durable pointer is not confirmed. Keep the claim for recovery. */
export class FileProvisionPersistenceError extends Error {
  constructor(cause?: unknown) {
    super('File provisioning persistence was not confirmed', { cause });
    this.name = 'FileProvisionPersistenceError';
  }
}

/** Dispatch may have created a remote copy. Only operator-verified absence can release its claim. */
export class FileProvisionOutcomeUnknownError extends FileProvisionPersistenceError {
  constructor(cause?: unknown) {
    super(cause);
    this.name = 'FileProvisionOutcomeUnknownError';
    this.message = 'File provisioning outcome is unknown; manual recovery is required';
  }
}

/** HTTP answers that mean the service turned the request down before storing anything. */
export function isStorageRefusalStatus(status: unknown): boolean {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 413:
    case 415:
    case 422:
    case 429:
      return true;
    default:
      return false;
  }
}

/** Only explicit denials establish that storage did not accept the operation. */
export function isDefinitiveFileStorageFailure(error: unknown): boolean {
  let current = error;
  // RAG wraps the HTTP failure; inspect at most two nested causes.
  for (let depth = 0; depth < 3; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    if (current instanceof FileCleanupRefusedError) return true;
    if (current instanceof RagEmbeddingError) {
      return current.code === 'RAG_EMBEDDING_REFUSED';
    }
    let status: unknown;
    let hasStatus = true;
    if (
      'response' in current &&
      typeof current.response === 'object' &&
      current.response !== null &&
      'status' in current.response
    ) {
      status = current.response.status;
    } else if (
      '$metadata' in current &&
      typeof current.$metadata === 'object' &&
      current.$metadata !== null &&
      'httpStatusCode' in current.$metadata
    ) {
      status = current.$metadata.httpStatusCode;
    } else if ('statusCode' in current) {
      status = current.statusCode;
    } else if ('status' in current) {
      status = current.status;
    } else {
      hasStatus = false;
    }
    if (hasStatus) return isStorageRefusalStatus(status);
    if ('code' in current) {
      switch (current.code) {
        case 'EACCES':
        case 'EPERM':
        case 'CODE_API_RATE_LIMITED':
          return true;
      }
    }
    if (!('cause' in current)) return false;
    current = current.cause;
  }
  return false;
}

type ProvisionEntry = {
  claim: FileStorageClaim;
  phase: 'upload' | 'commit' | 'release' | 'ambiguous';
  hasResult: boolean;
  search?: { namespace: string };
  value?: unknown;
  commit?: FileProvisionCommit;
  attempt?: Promise<unknown>;
  recovering?: boolean;
};

function scopeKey(scope: FileStorageScope): string {
  return JSON.stringify([scope.tenantId ?? null, scope.userId, scope.file_id]);
}

function fileScope(file: StorageIdentity, userId: string): FileStorageScope {
  return {
    file_id: file.file_id,
    userId: file.user?.toString() ?? userId,
    tenantId: file.tenantId,
  };
}

/** Retain local results across lost acknowledgements. MongoDB arbitrates interrupted deletes. */
export function createFileProvisionRecovery(): FileProvisionRecovery {
  const files = new Map<string, Map<string, ProvisionEntry>>();
  const deletions = new Map<string, DeletionEntry>();

  function remove(key: string, destination: string, entry: ProvisionEntry): void {
    const entries = files.get(key);
    if (entries?.get(destination) !== entry) return;
    entries.delete(destination);
    if (entries.size === 0) files.delete(key);
  }

  async function release(entry: ProvisionEntry, storage: RawProvisionStorage): Promise<void> {
    try {
      if (!(await storage.releaseFileProvision(entry.claim))) {
        throw new FileProvisionPersistenceError();
      }
    } catch (error) {
      if (error instanceof FileProvisionPersistenceError) throw error;
      throw new FileProvisionPersistenceError(error);
    }
  }

  async function settle(
    key: string,
    destination: string,
    entry: ProvisionEntry,
    storage: RawProvisionStorage,
  ): Promise<unknown> {
    if (entry.phase === 'ambiguous') throw new FileProvisionOutcomeUnknownError();
    if (entry.phase === 'commit' && entry.commit) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // Storage receives a copy so a failed adapter cannot alter the recovery payload.
          await confirmFileProvision(storage, structuredClone(entry.commit));
          entry.phase = 'release';
          break;
        } catch (error) {
          if (attempt === 1) throw error;
        }
      }
    }
    await release(entry, storage);
    remove(key, destination, entry);
    return entry.value;
  }

  function retry(
    key: string,
    destination: string,
    entry: ProvisionEntry,
    storage: RawProvisionStorage,
  ): Promise<unknown> {
    if (entry.attempt) return entry.attempt;
    entry.recovering = true;
    entry.attempt = Promise.resolve()
      .then(() => settle(key, destination, entry, storage))
      .finally(() => {
        entry.attempt = undefined;
        entry.recovering = false;
      });
    return entry.attempt;
  }

  async function run<T>(options: ProvisionRun<T>): Promise<T> {
    const { file, userId, storage, destination, upload, uniqueRemote, search } = options;
    const scope = fileScope(file, userId);
    const key = scopeKey(scope);
    if (deletions.has(key)) throw new Error('File provisioning conflicts with deletion');
    let entries = files.get(key);
    const existing = entries?.get(destination);
    if (entries && existing?.phase === 'ambiguous' && uniqueRemote) {
      /* A new upload cannot collide with the unknown one, so it takes the destination. The
       * unknown attempt stays in this scope under its own NUL-prefixed key: recovery and
       * deletion still fail closed on it, and its stored claim is never released. */
      entries.delete(destination);
      entries.set(`\0${existing.claim.token}`, existing);
    } else if (existing) {
      const reusable = existing.phase !== 'release' || existing.hasResult;
      const value = await (existing.attempt ?? retry(key, destination, existing, storage));
      // Only values from this exact scope and destination cross the internal generic map.
      if (reusable) return value as T;
      return run(options);
    }
    if (!entries) {
      entries = new Map();
      files.set(key, entries);
    }
    const entry: ProvisionEntry = {
      claim: Object.freeze({ ...scope, token: randomUUID() }),
      phase: 'upload',
      hasResult: false,
      search,
    };
    entries.set(destination, entry);
    const execute = async (): Promise<T> => {
      let acquired: boolean;
      try {
        acquired = await storage.acquireFileProvision(
          search ? { ...entry.claim, search } : entry.claim,
        );
      } catch (error) {
        // The claim may be durable even when its acknowledgement was lost.
        entry.phase = 'release';
        throw new FileProvisionPersistenceError(error);
      }
      if (!acquired) {
        remove(key, destination, entry);
        throw new Error('File provisioning conflicts with deletion or a missing record');
      }
      let result: FileProvisionResult<T>;
      let uploadStarted = false;
      try {
        result = await upload(entry.claim, (outcome) => {
          uploadStarted = outcome !== 'rejected';
        });
      } catch (error) {
        if (uploadStarted && !isDefinitiveFileStorageFailure(error)) {
          entry.phase = 'ambiguous';
          if (search && error instanceof RagEmbeddingError && error.answered) {
            // Best effort: an unrecorded answer only delays deletion until the upload is old enough.
            await storage.settleFileProvision?.(entry.claim).catch(() => false);
          }
          throw new FileProvisionOutcomeUnknownError(error);
        }
        entry.phase = 'release';
        try {
          await release(entry, storage);
          remove(key, destination, entry);
        } catch {
          // Preserve the upload error while retaining release-only recovery.
        }
        throw error;
      }
      entry.value = result.value;
      entry.hasResult = true;
      entry.commit = { ...structuredClone(result.commit), claim: entry.claim };
      entry.phase = 'commit';
      await settle(key, destination, entry, storage);
      return result.value;
    };
    entry.attempt = Promise.resolve()
      .then(execute)
      .finally(() => {
        entry.attempt = undefined;
      });
    return entry.attempt as Promise<T>;
  }

  async function releaseDeletion(entry: DeletionEntry, storage: FileDeleteStorage): Promise<void> {
    if (
      !(await storage.releaseFileDeletion({
        ...entry.claim,
        retainDeletion: entry.retainDeletion,
        ...(entry.restoreIntactAt && {
          restoreIntact: true,
          restoreIntactAt: entry.restoreIntactAt,
        }),
        ...(entry.hasResult && { finished: true }),
        ...(entry.complete && { complete: true }),
      }))
    ) {
      // Keep retryable release failures, but do not cache a superseded owner forever.
      if (storage.renewFileDeletion && !(await storage.renewFileDeletion(entry.claim))) {
        deletions.delete(scopeKey(entry.claim));
      }
      throw new Error('File deletion claim could not be released');
    }
  }

  function stuckSearch(
    key: string,
    scope: FileStorageScope,
    deletionToken: string,
    uploads: FileSearchUpload[],
    storage: FileDeleteStorage,
  ): StuckSearchUploads {
    return {
      namespaces: [...new Set(uploads.map(({ namespace }) => namespace))],
      async release() {
        for (const { token } of uploads) {
          if (!(await storage.releaseFileProvision({ ...scope, token, deletionToken }))) {
            throw new FileProvisionPersistenceError();
          }
        }
        const tokens = new Set(uploads.map(({ token }) => token));
        for (const [destination, entry] of files.get(key) ?? []) {
          if (tokens.has(entry.claim.token)) remove(key, destination, entry);
        }
      },
    };
  }

  async function runDeletion<T>(options: DeletionRun<T>): Promise<T> {
    const { file, userId, storage, operation, rememberCompletion, searchSettledBefore } = options;
    const scope = fileScope(file, userId);
    const key = scopeKey(scope);
    const existing = deletions.get(key);
    if (existing?.active) throw new Error('File deletion conflicts with active storage work');
    if (existing) {
      existing.active = true;
      try {
        // An unacknowledged acquisition may have resumed an older deletion intent.
        if (existing.phase === 'acquire') existing.retainDeletion = true;
        await releaseDeletion(existing, storage);
        if (existing.hasResult) {
          deletions.delete(key);
          options.onClaim?.(existing.claim.token, existing.updatedAt);
          return existing.value as T;
        }
      } finally {
        existing.active = false;
      }
    }
    const entry: DeletionEntry = {
      claim: Object.freeze({
        ...scope,
        updatedAt: file.updatedAt,
        expiredAt: file.expiredAt,
        ...(file.purgeClaim && { purgeClaim: file.purgeClaim }),
        ...(searchSettledBefore && { searchSettledBefore }),
        ...(options.unverifiedCodeRef && { unverifiedCodeRef: true }),
        token: randomUUID(),
      }),
      phase: 'acquire',
      active: true,
      retainDeletion: true,
      resumed: false,
      primaryConfirmed: false,
      uncertain: false,
      hasResult: false,
    };
    // Register before any adapter runs, including synchronous/reentrant adapters.
    deletions.set(key, entry);
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      try {
        await storage.recovery.recover(scope, storage);
      } catch (error) {
        deletions.delete(key);
        throw error;
      }
      const acquired = await storage.acquireFileDeletion(entry.claim);
      if (!acquired) {
        deletions.delete(key);
        throw new Error('File deletion conflicts with active storage work');
      }
      entry.updatedAt = acquired.updatedAt;
      const renew = storage.renewFileDeletion;
      if (renew) {
        let renewing = false;
        timer = setInterval(async () => {
          if (renewing) return;
          renewing = true;
          try {
            if (!(await renew(entry.claim))) clearInterval(timer);
          } catch {
            // Retry on the next tick. Every write still needs this token.
          } finally {
            renewing = false;
          }
        }, 60_000);
        timer.unref?.();
      }
      entry.resumed = acquired.resumed;
      entry.retainDeletion = acquired.resumed;
      entry.intactAt = acquired.intactAt;
      entry.phase = 'operation';
      let value: T;
      try {
        options.onClaim?.(entry.claim.token, entry.updatedAt);
        value = await operation(
          (confirmed = true) => {
            entry.retainDeletion = true;
            entry.primaryConfirmed = entry.primaryConfirmed || confirmed;
          },
          () => {
            entry.uncertain = true;
            entry.retainDeletion = true;
          },
          rememberCompletion ? acquired.complete : undefined,
          acquired.searchUploads &&
            stuckSearch(key, scope, entry.claim.token, acquired.searchUploads, storage),
        );
      } catch (error) {
        if (
          !entry.resumed &&
          !entry.primaryConfirmed &&
          !entry.uncertain &&
          isDefinitiveFileStorageFailure(error)
        ) {
          entry.retainDeletion = false;
          if (entry.intactAt && error instanceof FileCleanupRefusedError) {
            entry.restoreIntactAt = entry.intactAt;
          }
        }
        entry.phase = 'release';
        try {
          await releaseDeletion(entry, storage);
          deletions.delete(key);
        } catch {
          // Preserve the operation failure and retain the original release token.
        }
        throw error;
      }
      entry.value = value;
      entry.hasResult = true;
      if (rememberCompletion && entry.primaryConfirmed) entry.complete = true;
      entry.phase = 'release';
      await releaseDeletion(entry, storage);
      deletions.delete(key);
      return value;
    } finally {
      clearInterval(timer);
      entry.active = false;
    }
  }

  return {
    run,
    delete: runDeletion,
    async recover(scope, storage) {
      const key = scopeKey(scope);
      const entries = files.get(key);
      if (!entries) return;
      const attempts: Promise<unknown>[] = [];
      for (const [destination, entry] of entries) {
        if (entry.phase === 'upload' || (entry.attempt && !entry.recovering)) continue;
        // The durable claim decides whether deletion may take over an unknown search upload.
        if (entry.phase === 'ambiguous' && entry.search) continue;
        attempts.push(retry(key, destination, entry, storage));
      }
      await Promise.all(attempts);
    },
  };
}

/** A durable claim spans upload, pointer persistence and release. */
export function withFileProvisioning<T>({
  operation,
  storage,
  ...options
}: Omit<ProvisionRun<T>, 'upload' | 'storage'> & {
  storage: FileProvisionStorage;
  operation: (
    claim: FileStorageClaim,
    onUploadStart: FileStorageUploadObserver,
  ) => Promise<FileProvisionResult<T>>;
}): Promise<T> {
  return storage.recovery.run({ ...options, storage, upload: operation });
}

/** Successful primary removal leaves deletion intent until conditional metadata finalization. */
export function withFileDeletion<T>(options: DeletionRun<T>): Promise<T> {
  return options.storage.recovery.delete(options);
}

/** A missing or replaced claim cannot publish a newly uploaded copy. */
export async function confirmFileProvision(
  storage: Pick<RawProvisionStorage, 'commitFileProvision'>,
  data: FileProvisionCommit,
): Promise<void> {
  try {
    if (!(await storage.commitFileProvision(data))) throw new FileProvisionPersistenceError();
  } catch (error) {
    if (error instanceof FileProvisionPersistenceError) throw error;
    throw new FileProvisionPersistenceError(error);
  }
}
