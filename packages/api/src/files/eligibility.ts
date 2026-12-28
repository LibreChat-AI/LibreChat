import { getSettledSearchUploads } from '@librechat/data-schemas';
import { FileSources, getCodeEnvRefs } from 'librechat-data-provider';
import type { CodeEnvReferenceSet, TFileConfig } from 'librechat-data-provider';
import type { FileClaims } from '@librechat/data-schemas';
import { getSearchSettledBefore } from './locks';

type VectorOwnership = {
  embeddingOwnersComplete?: boolean;
  embeddingOwnersTrackedAt?: Date | string;
  unrecordedUpload?: true;
  metadata?: { embeddedEntities?: string[] };
};

/** A check that refused a deletion before any request left for storage. */
export class FileCleanupRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileCleanupRefusedError';
  }
}

export function assertRetainedFileCleanup(
  embedded: boolean | undefined,
  hasCodeEnvRef: boolean,
  enabled: boolean | undefined,
): void {
  if ((embedded === true || hasCodeEnvRef) && enabled !== true) {
    throw new FileCleanupRefusedError(
      'File cleanup is off: once every server and rollback target runs v0.8.9 or newer, set fileConfig.retainedFileCleanup to true (see UPGRADING.md)',
    );
  }
}

/** Validates the same ownership proof for preflight and vector deletion. */
export function assertVectorOwnership(
  file: VectorOwnership,
  ownershipTrackingStart?: string,
): void {
  const entities = file.metadata?.embeddedEntities;
  if (
    entities != null &&
    (!Array.isArray(entities) || entities.some((id) => typeof id !== 'string' || !id))
  ) {
    throw new FileCleanupRefusedError('Invalid file embedding snapshot');
  }
  if (file.embeddingOwnersComplete !== true) {
    throw new FileCleanupRefusedError(
      "Complete vector ownership must be recorded before deletion: remove this file's vectors, then run npm run recover-file-embeddings (see UPGRADING.md)",
    );
  }
  if (file.unrecordedUpload !== true) {
    const start = ownershipTrackingStart == null ? NaN : Date.parse(ownershipTrackingStart);
    const tracked = file.embeddingOwnersTrackedAt;
    let trackedAt = NaN;
    if (tracked instanceof Date) trackedAt = tracked.getTime();
    else if (typeof tracked === 'string') trackedAt = Date.parse(tracked);
    const now = Date.now();
    // Old writers can preserve the boolean while dropping owners. Exclude the overlap era.
    if (!Number.isFinite(start) || start > now) {
      throw new FileCleanupRefusedError(
        'Set fileConfig.vectorOwnershipTrackingStart to a past UTC time from which every server records file owners (see UPGRADING.md)',
      );
    }
    if (!Number.isFinite(trackedAt) || trackedAt < start || trackedAt > now) {
      throw new FileCleanupRefusedError(
        "This file's owners were recorded before fileConfig.vectorOwnershipTrackingStart, so they are not trusted (see UPGRADING.md)",
      );
    }
  }
}

/** Vectors cannot be removed by a server that has no RAG API to ask. */
export function assertVectorStore(ragEnabled: boolean | undefined): void {
  if (ragEnabled === false) {
    throw new FileCleanupRefusedError(
      'RAG API is not configured: set RAG_API_URL so that file vectors can be deleted',
    );
  }
}

/** Why this server is not set up to delete every copy of a file, or `null` if it is. */
export function getCleanupRefusal(
  file: VectorOwnership &
    Pick<FileClaims, 'storageOperations'> & { embedded?: boolean; source?: string },
  config?: Pick<
    TFileConfig,
    'retainedFileCleanup' | 'vectorOwnershipTrackingStart' | 'vectorUploadSettleHours'
  >,
  ragEnabled?: boolean,
): string | null {
  /* A text record lives in the database alone, so no setting decides whether it can go. */
  if (file.source === FileSources.text) return null;
  try {
    const refs = getCodeEnvRefs(file.metadata as CodeEnvReferenceSet | undefined);
    assertRetainedFileCleanup(file.embedded, refs.length > 0, config?.retainedFileCleanup);
    if (file.embedded === true) {
      assertVectorStore(ragEnabled);
      assertVectorOwnership(file, config?.vectorOwnershipTrackingStart);
    } else if (ragEnabled === false && file.storageOperations?.provisioning?.length) {
      // An unanswered upload can leave vectors without ever setting embedded.
      const settled = getSearchSettledBefore(config?.vectorUploadSettleHours);
      if (getSettledSearchUploads(file.storageOperations, settled)?.length) {
        assertVectorStore(ragEnabled);
      }
    }
    return null;
  } catch (error) {
    if (error instanceof FileCleanupRefusedError) return error.message;
    throw error;
  }
}
