import { ObjectId } from 'mongodb';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { Connection } from 'mongoose';
import type { Filter } from 'mongodb';

const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;
const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 10_000;
const DEFAULT_RECORD_LIMIT = 500;
const MAX_RECORD_LIMIT = 10_000;
const DEFAULT_TENANT_SUMMARY_LIMIT = 1_000;
const MAX_TENANT_SUMMARY_LIMIT = 10_000;
const DEFAULT_MAX_TIME_MS = 60_000;
const MAX_TIME_MS_LIMIT = 2_147_483_647;

const CODE_CONTEXTS = new Set<string>([
  FileContext.execute_code,
  FileContext.execute_code_snapshot,
]);

export type CodeUploadClassification = 'code' | 'unclassified' | 'search';

export interface CodeUploadRecoveryOptions {
  /** Preview stuck records without mutating MongoDB. Defaults to true. */
  dryRun?: boolean;
  /**
   * Required when `dryRun` is false. Acknowledges that LibreChat writer processes are stopped
   * (or drained and restarted before resuming service so process-local in-memory ambiguous entries
   * are cleared) and that already-submitted external uploads have finished or timed out.
   */
  writersPaused?: boolean;
  /**
   * Tenant scope:
   * - `undefined`: scan across all tenants (including unscoped records)
   * - `null`: scan only unscoped / single-tenant records (`tenantId` absent or `null`)
   * - non-empty string: scan only that tenant
   */
  tenantId?: string | null;
  /** Optional 24-hex user ObjectId filter. Matches both BSON ObjectId and 24-hex string owners. */
  userId?: string;
  /** Optional `file_id` filter. Explicit single-file recovery is eligible across classifications. */
  fileId?: string;
  /** Include unclassified stuck files (e.g. first-turn deferred Code API uploads) in bulk apply. */
  includeUnclassified?: boolean;
  /** Include files with vector/search markers in bulk apply after verifying vector store state. */
  includeSearch?: boolean;
  /** Cursor batch size (1..10000). Defaults to 100. */
  batchSize?: number;
  /** Cap on listed `records` entries (0..10000). Does not limit scan or apply. Defaults to 500. */
  recordLimit?: number;
  /** Cap on distinct entries in `tenants` summary (1..10000). Defaults to 1000. */
  tenantSummaryLimit?: number;
  /** Per-operation server timeout in milliseconds. Defaults to 60000. */
  maxTimeMS?: number;
}

export interface StuckCodeUploadRecord {
  recordId: string;
  file_id: string;
  user: string;
  tenantId: string | null;
  classification: CodeUploadClassification;
  context: string | null;
  source: string | null;
  claimCount: number;
  hasCodeEnvRef: boolean;
  codeDestination: boolean;
  embedded: boolean;
  searchDestination: boolean;
  updatedAt: string | null;
}

export interface CodeUploadRecoveryTenantSummary {
  tenantId: string | null;
  matchedFiles: number;
  resolvedFiles: number;
  releasedClaims: number;
  skipped: number;
}

export interface CodeUploadRecoveryResult {
  dryRun: boolean;
  tenantScope: 'all' | 'none' | string;
  matchedFiles: number;
  totalClaims: number;
  resolvedFiles: number;
  releasedClaims: number;
  skipped: number;
  skippedChanged: number;
  skippedMalformed: number;
  skippedUnclassified: number;
  skippedSearch: number;
  byClassification: Record<CodeUploadClassification, number>;
  tenants: CodeUploadRecoveryTenantSummary[];
  tenantsTruncated: boolean;
  records: StuckCodeUploadRecord[];
  recordsTruncated: boolean;
}

/** Raised when recovery fails mid-run, preserving confirmed counts up to the failure point. */
export class CodeUploadRecoveryError extends Error {
  readonly partialResult: CodeUploadRecoveryResult;
  readonly cause?: unknown;

  constructor(message: string, partialResult: CodeUploadRecoveryResult, cause?: unknown) {
    super(message);
    this.name = 'CodeUploadRecoveryError';
    this.partialResult = partialResult;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

interface FileRow {
  _id: unknown;
  file_id?: unknown;
  user?: unknown;
  tenantId?: unknown;
  context?: unknown;
  source?: unknown;
  filepath?: unknown;
  bytes?: unknown;
  storageKey?: unknown;
  embedded?: unknown;
  updatedAt?: unknown;
  metadata?: unknown;
  storageOperations?: unknown;
}

const UNFINISHED_SNAPSHOT_FILTER: Filter<FileRow> = {
  context: FileContext.execute_code_snapshot,
  filepath: { $exists: false },
  bytes: { $exists: false },
  storageKey: { $exists: false },
};

const NO_SEARCH_MARKERS_FILTER: Filter<FileRow> = {
  embedded: { $ne: true },
  'metadata.searchDestination': { $ne: true },
  'metadata.embeddedEntities.0': { $exists: false },
  'storageOperations.searchUploads.0': { $exists: false },
};

const CODE_MARKERS_FILTER: Filter<FileRow> = {
  $or: [
    { 'metadata.codeEnvRef': { $ne: null } },
    { 'metadata.codeEnvRefs': { $type: 'object', $ne: {} } },
    { 'metadata.codeDestination': true },
    { context: { $in: [FileContext.execute_code, FileContext.execute_code_snapshot] } },
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isObjectIdInstance(value: unknown): value is ObjectId {
  if (value instanceof ObjectId) return true;
  return (
    value !== null &&
    typeof value === 'object' &&
    '_bsontype' in value &&
    (value as { _bsontype?: unknown })._bsontype === 'ObjectId' &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  );
}

function parseRecordId(value: unknown): string | null {
  if (isObjectIdInstance(value)) return value.toHexString();
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return null;
}

function parseOwnerId(value: unknown): string | null {
  if (isObjectIdInstance(value)) return value.toHexString();
  if (typeof value === 'string' && OBJECT_ID_HEX.test(value)) return value;
  return null;
}

function parseProvisioningTokens(storageOperations: unknown): string[] | null {
  if (!isRecord(storageOperations)) return null;
  const provisioning = storageOperations.provisioning;
  if (!Array.isArray(provisioning) || provisioning.length === 0) return null;
  const tokens: string[] = [];
  for (const item of provisioning) {
    if (typeof item !== 'string' || item.trim().length === 0) return null;
    tokens.push(item);
  }
  return tokens;
}

function hasCodeEnvRef(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  if (metadata.codeEnvRef != null) return true;
  const refs = metadata.codeEnvRefs;
  return isRecord(refs) && Object.keys(refs).length > 0;
}

function hasSearchMarkers(
  embedded: unknown,
  metadata: Record<string, unknown> | undefined,
  storageOperations: unknown,
): boolean {
  if (embedded === true) return true;
  const uploads = isRecord(storageOperations) ? storageOperations.searchUploads : undefined;
  if (Array.isArray(uploads) && uploads.length > 0) return true;
  if (!metadata) return false;
  if (metadata.searchDestination === true) return true;
  return Array.isArray(metadata.embeddedEntities) && metadata.embeddedEntities.length > 0;
}

function classifyFile(
  context: string | null,
  embedded: unknown,
  metadata: Record<string, unknown> | undefined,
  storageOperations: unknown,
): {
  classification: CodeUploadClassification;
  hasCodeRef: boolean;
  codeDestination: boolean;
  searchDestination: boolean;
} {
  const hasCodeRef = hasCodeEnvRef(metadata);
  const codeDestination = metadata?.codeDestination === true;
  const searchDestination = metadata?.searchDestination === true;
  if (hasSearchMarkers(embedded, metadata, storageOperations)) {
    return {
      classification: 'search',
      hasCodeRef,
      codeDestination,
      searchDestination,
    };
  }
  const hasCodeMarker =
    hasCodeRef || codeDestination || (context !== null && CODE_CONTEXTS.has(context));
  return {
    classification: hasCodeMarker ? 'code' : 'unclassified',
    hasCodeRef,
    codeDestination,
    searchDestination,
  };
}

function validatePositiveInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

interface NormalizedOptions {
  dryRun: boolean;
  writersPaused: boolean;
  tenantId: string | null | undefined;
  tenantScope: 'all' | 'none' | string;
  userId: string | undefined;
  fileId: string | undefined;
  includeUnclassified: boolean;
  includeSearch: boolean;
  batchSize: number;
  recordLimit: number;
  tenantSummaryLimit: number;
  maxTimeMS: number;
}

function validateOptions(options: CodeUploadRecoveryOptions): NormalizedOptions {
  const dryRun = options.dryRun ?? true;
  const writersPaused = options.writersPaused ?? false;
  const includeUnclassified = options.includeUnclassified ?? false;
  const includeSearch = options.includeSearch ?? false;

  if (typeof dryRun !== 'boolean') {
    throw new TypeError('dryRun must be a boolean');
  }
  if (typeof writersPaused !== 'boolean') {
    throw new TypeError('writersPaused must be a boolean');
  }
  if (typeof includeUnclassified !== 'boolean') {
    throw new TypeError('includeUnclassified must be a boolean');
  }
  if (typeof includeSearch !== 'boolean') {
    throw new TypeError('includeSearch must be a boolean');
  }
  if (!dryRun && !writersPaused) {
    throw new Error(
      'Code upload recovery requires paused and drained writers (pass writersPaused: true)',
    );
  }

  let tenantId: string | null | undefined;
  let tenantScope: 'all' | 'none' | string = 'all';
  if (options.tenantId === null) {
    tenantId = null;
    tenantScope = 'none';
  } else if (options.tenantId !== undefined) {
    if (typeof options.tenantId !== 'string' || options.tenantId.trim().length === 0) {
      throw new RangeError('tenantId must be a non-empty string, null, or undefined');
    }
    tenantId = options.tenantId.trim();
    tenantScope = tenantId;
  }

  let userId: string | undefined;
  if (options.userId !== undefined) {
    if (typeof options.userId !== 'string' || !OBJECT_ID_HEX.test(options.userId)) {
      throw new RangeError('userId must be a valid 24-character hex ObjectId');
    }
    userId = options.userId;
  }

  let fileId: string | undefined;
  if (options.fileId !== undefined) {
    if (typeof options.fileId !== 'string' || options.fileId.trim().length === 0) {
      throw new RangeError('fileId must be a non-empty string');
    }
    fileId = options.fileId.trim();
  }

  const batchSize = validatePositiveInt(
    options.batchSize ?? DEFAULT_BATCH_SIZE,
    'batchSize',
    1,
    MAX_BATCH_SIZE,
  );
  const recordLimit = validatePositiveInt(
    options.recordLimit ?? DEFAULT_RECORD_LIMIT,
    'recordLimit',
    0,
    MAX_RECORD_LIMIT,
  );
  const tenantSummaryLimit = validatePositiveInt(
    options.tenantSummaryLimit ?? DEFAULT_TENANT_SUMMARY_LIMIT,
    'tenantSummaryLimit',
    1,
    MAX_TENANT_SUMMARY_LIMIT,
  );
  const maxTimeMS = validatePositiveInt(
    options.maxTimeMS ?? DEFAULT_MAX_TIME_MS,
    'maxTimeMS',
    1,
    MAX_TIME_MS_LIMIT,
  );

  return {
    dryRun,
    writersPaused,
    tenantId,
    tenantScope,
    userId,
    fileId,
    includeUnclassified,
    includeSearch,
    batchSize,
    recordLimit,
    tenantSummaryLimit,
    maxTimeMS,
  };
}

function buildTenantList(
  summaries: Map<string | null, CodeUploadRecoveryTenantSummary>,
): CodeUploadRecoveryTenantSummary[] {
  return [...summaries.values()].sort((a, b) => {
    if (a.tenantId === b.tenantId) return 0;
    if (a.tenantId === null) return -1;
    if (b.tenantId === null) return 1;
    return a.tenantId.localeCompare(b.tenantId);
  });
}

function snapshotResult(
  state: Omit<CodeUploadRecoveryResult, 'tenants'>,
  tenantSummaries: Map<string | null, CodeUploadRecoveryTenantSummary>,
): CodeUploadRecoveryResult {
  return {
    ...state,
    byClassification: { ...state.byClassification },
    records: [...state.records],
    tenants: buildTenantList(tenantSummaries),
  };
}

/**
 * Finds `File` records left with stuck `storageOperations.provisioning` claims after an
 * interrupted Code API upload ("outcome unknown") and, on explicit apply, releases their observed
 * claim tokens so deletion, trashing, and account erasure are unblocked.
 *
 * Uses the native `files` collection so maintenance can run across every tenant without triggering
 * request-scoped tenant isolation or compiling models/seeders. Every mutation re-verifies exact
 * tenant ownership, flat-string-array claim equality, and eligibility atomically.
 */
export async function recoverStuckCodeUploads(
  connection: Connection,
  options: CodeUploadRecoveryOptions = {},
): Promise<CodeUploadRecoveryResult> {
  const normalized = validateOptions(options);
  const db = connection?.db;
  if (!db) {
    throw new Error('Code upload recovery requires an open database connection');
  }

  const files = db.collection<FileRow>('files', { readPreference: 'primary' });
  const andClauses: Filter<FileRow>[] = [
    { 'storageOperations.provisioning.0': { $exists: true } },
    { 'storageOperations.deleting': { $exists: false } },
    { 'storageOperations.deletionPending': { $ne: true } },
    { source: { $ne: FileSources.vectordb } },
    { $nor: [UNFINISHED_SNAPSHOT_FILTER] },
  ];

  if (normalized.tenantId === null) {
    andClauses.push({ tenantId: { $eq: null } });
  } else if (normalized.tenantId !== undefined) {
    andClauses.push({ tenantId: { $eq: normalized.tenantId } });
  }

  if (normalized.userId !== undefined) {
    const objectId = new ObjectId(normalized.userId);
    const ownerCandidates = [
      ...new Set<ObjectId | string>([objectId, normalized.userId, normalized.userId.toLowerCase()]),
    ];
    andClauses.push({ user: { $in: ownerCandidates } });
  }

  if (normalized.fileId !== undefined) {
    andClauses.push({ file_id: { $eq: normalized.fileId } });
  }

  const state: Omit<CodeUploadRecoveryResult, 'tenants'> = {
    dryRun: normalized.dryRun,
    tenantScope: normalized.tenantScope,
    matchedFiles: 0,
    totalClaims: 0,
    resolvedFiles: 0,
    releasedClaims: 0,
    skipped: 0,
    skippedChanged: 0,
    skippedMalformed: 0,
    skippedUnclassified: 0,
    skippedSearch: 0,
    byClassification: {
      code: 0,
      unclassified: 0,
      search: 0,
    },
    tenantsTruncated: false,
    records: [],
    recordsTruncated: false,
  };
  const tenantSummaries = new Map<string | null, CodeUploadRecoveryTenantSummary>();

  const trackTenant = (tenantId: string | null): CodeUploadRecoveryTenantSummary | undefined => {
    const existing = tenantSummaries.get(tenantId);
    if (existing) return existing;
    if (tenantSummaries.size >= normalized.tenantSummaryLimit) {
      state.tenantsTruncated = true;
      return undefined;
    }
    const created: CodeUploadRecoveryTenantSummary = {
      tenantId,
      matchedFiles: 0,
      resolvedFiles: 0,
      releasedClaims: 0,
      skipped: 0,
    };
    tenantSummaries.set(tenantId, created);
    return created;
  };

  const cursor = files
    .find(
      { $and: andClauses },
      {
        projection: {
          _id: 1,
          file_id: 1,
          user: 1,
          tenantId: 1,
          context: 1,
          source: 1,
          embedded: 1,
          updatedAt: 1,
          'metadata.codeEnvRef': 1,
          'metadata.codeEnvRefs': 1,
          'metadata.codeDestination': 1,
          'metadata.searchDestination': 1,
          'metadata.embeddedEntities': 1,
          'storageOperations.provisioning': 1,
          'storageOperations.searchUploads': 1,
        },
        maxTimeMS: normalized.maxTimeMS,
      },
    )
    .batchSize(normalized.batchSize);

  let primaryError: unknown;
  let closeError: unknown;
  try {
    for await (const row of cursor) {
      const recordId = parseRecordId(row._id);
      const userId = parseOwnerId(row.user);
      const fileId =
        typeof row.file_id === 'string' && row.file_id.trim().length > 0 ? row.file_id : null;
      const validTenant = row.tenantId == null || typeof row.tenantId === 'string';
      const tokens = parseProvisioningTokens(row.storageOperations);

      if (!recordId || !userId || !fileId || !validTenant || !tokens) {
        state.skipped++;
        state.skippedMalformed++;
        continue;
      }

      const tenantId = typeof row.tenantId === 'string' ? row.tenantId : null;
      const context = typeof row.context === 'string' ? row.context : null;
      const source = typeof row.source === 'string' ? row.source : null;
      const metadata = isRecord(row.metadata) ? row.metadata : undefined;
      const { classification, hasCodeRef, codeDestination, searchDestination } = classifyFile(
        context,
        row.embedded,
        metadata,
        row.storageOperations,
      );
      const updatedAt =
        row.updatedAt instanceof Date && !Number.isNaN(row.updatedAt.getTime())
          ? row.updatedAt.toISOString()
          : null;

      state.matchedFiles++;
      state.totalClaims += tokens.length;
      state.byClassification[classification]++;
      const tenantEntry = trackTenant(tenantId);
      if (tenantEntry) tenantEntry.matchedFiles++;

      if (state.records.length < normalized.recordLimit) {
        state.records.push({
          recordId,
          file_id: fileId,
          user: userId,
          tenantId,
          classification,
          context,
          source,
          claimCount: tokens.length,
          hasCodeEnvRef: hasCodeRef,
          codeDestination,
          embedded: row.embedded === true,
          searchDestination,
          updatedAt,
        });
      } else {
        state.recordsTruncated = true;
      }

      if (normalized.dryRun) {
        continue;
      }

      const explicitlyTargeted = normalized.fileId !== undefined;
      if (!explicitlyTargeted) {
        if (classification === 'unclassified' && !normalized.includeUnclassified) {
          state.skipped++;
          state.skippedUnclassified++;
          if (tenantEntry) tenantEntry.skipped++;
          continue;
        }
        if (classification === 'search' && !normalized.includeSearch) {
          state.skipped++;
          state.skippedSearch++;
          if (tenantEntry) tenantEntry.skipped++;
          continue;
        }
      }

      const updateConditions: Filter<FileRow>[] = [
        { _id: { $eq: row._id } },
        { file_id: { $eq: fileId } },
        { user: { $eq: row.user } },
        { tenantId: { $eq: tenantId } },
        { source: { $ne: FileSources.vectordb } },
        { $nor: [UNFINISHED_SNAPSHOT_FILTER] },
        { 'storageOperations.deleting': { $exists: false } },
        { 'storageOperations.deletionPending': { $ne: true } },
        // Require exact flat string-array equality so `[token]` cannot match `[[token]]`.
        { 'storageOperations.provisioning': { $eq: tokens } },
        { 'storageOperations.provisioning': { $size: tokens.length } },
        {
          'storageOperations.provisioning': {
            $not: { $elemMatch: { $not: { $type: 'string' } } },
          },
        },
      ];

      if (!explicitlyTargeted && normalized.includeSearch && !normalized.includeUnclassified) {
        // A file can lose its last code or search marker after the scan.
        updateConditions.push({ $or: [CODE_MARKERS_FILTER, { $nor: [NO_SEARCH_MARKERS_FILTER] }] });
      } else if (!explicitlyTargeted && !normalized.includeSearch) {
        updateConditions.push(NO_SEARCH_MARKERS_FILTER);
        if (classification === 'code') {
          updateConditions.push(CODE_MARKERS_FILTER);
        }
      }

      const updateResult = await files.updateOne(
        { $and: updateConditions },
        {
          $pullAll: { 'storageOperations.provisioning': tokens },
          $pull: { 'storageOperations.searchUploads': { token: { $in: tokens } } },
        },
        {
          writeConcern: { w: 'majority', wtimeoutMS: normalized.maxTimeMS },
          maxTimeMS: normalized.maxTimeMS,
        },
      );

      if (updateResult.modifiedCount === 1) {
        state.resolvedFiles++;
        state.releasedClaims += tokens.length;
        if (tenantEntry) {
          tenantEntry.resolvedFiles++;
          tenantEntry.releasedClaims += tokens.length;
        }
      } else {
        state.skipped++;
        state.skippedChanged++;
        if (tenantEntry) tenantEntry.skipped++;
      }
    }
  } catch (error) {
    primaryError = error;
    throw new CodeUploadRecoveryError(
      'Code upload recovery failed before completing scan or apply',
      snapshotResult(state, tenantSummaries),
      error,
    );
  } finally {
    try {
      await cursor.close();
    } catch (error) {
      if (!primaryError) {
        closeError = error;
      }
    }
  }

  if (closeError) {
    throw new CodeUploadRecoveryError(
      'Code upload recovery failed while closing cursor',
      snapshotResult(state, tenantSummaries),
      closeError,
    );
  }

  return snapshotResult(state, tenantSummaries);
}
