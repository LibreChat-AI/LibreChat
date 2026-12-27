import { getSettledSearchUploads } from '@librechat/data-schemas';
import { fileConfig as defaultFileConfig } from 'librechat-data-provider';
import type { FileClaims, FileClaimsQuery } from '@librechat/data-schemas';
import type { FileLock } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '../utils/errors';

export type FileLockDeps = {
  getClaimedFiles: (data: FileClaimsQuery) => Promise<FileClaims[]>;
  logger: { error: (message: string, metadata: unknown) => void };
};

/** The latest date there is, so that every search upload counts as finished by then. */
const END_OF_TIME = new Date(8.64e15);

const getSettleMs = (hours: number = defaultFileConfig.vectorUploadSettleHours): number =>
  hours * 3_600_000;

/** Search uploads the RAG API never answered count as finished when they started before this. */
export function getSearchSettledBefore(hours: number | undefined, now: Date = new Date()): Date {
  return new Date(now.getTime() - getSettleMs(hours));
}

/** The lock that keeps this file from being deleted now, or null when nothing does. */
export function describeFileLock(
  file: FileClaims,
  hours: number | undefined,
  now: Date = new Date(),
): FileLock | null {
  const { file_id, storageOperations } = file;
  if (getSettledSearchUploads(storageOperations, getSearchSettledBefore(hours, now))) return null;
  /** Every claim must be a search upload, because only those end on their own. */
  const uploads = getSettledSearchUploads(storageOperations, END_OF_TIME);
  if (!uploads) return { file_id };
  const waiting = uploads.filter(({ answered }) => !answered);
  const latest = Math.max(...waiting.map(({ startedAt }) => startedAt.getTime()));
  return { file_id, until: new Date(latest + getSettleMs(hours)).toISOString() };
}

/**
 * Explains which of these files could not be deleted because an upload still holds them. It only
 * informs, so a failed lookup never changes the outcome it explains.
 */
export async function findFileLocks(
  { settleHours, ...query }: FileClaimsQuery & { settleHours?: number },
  { getClaimedFiles, logger }: FileLockDeps,
  now: Date = new Date(),
): Promise<FileLock[]> {
  if (query.fileIds.length === 0) return [];
  try {
    const files = await getClaimedFiles(query);
    return files.flatMap((file) => describeFileLock(file, settleHours, now) ?? []);
  } catch (error) {
    logger.error('[files] Could not look up file locks', getSafeErrorMetadata(error));
    return [];
  }
}
