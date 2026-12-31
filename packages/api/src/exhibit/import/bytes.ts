import { isUtf8 } from 'node:buffer';
import { addAbortSignal } from 'node:stream';
import type { Readable } from 'node:stream';
import type { ImportBudget, ImportFaultCode } from './types';

/** Reads no more than `limit` bytes. What a record says about the size of a file is not relied on. */
export async function readBounded(
  stream: Readable,
  limit: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of signal ? addAbortSignal(signal, stream) : stream) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > limit) {
      /** Leaving the loop ends the stream. */
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** How large the next file may be, and which of the two limits that comes from. */
export function roomOf(budget: ImportBudget): {
  max: number;
  code: ImportFaultCode;
  limit: number;
} {
  return budget.left < budget.fileSize
    ? { max: budget.left, code: 'version_too_large', limit: budget.versionSize }
    : { max: budget.fileSize, code: 'file_too_large', limit: budget.fileSize };
}

export const toContent = (bytes: Buffer): string | Buffer =>
  isUtf8(bytes) ? bytes.toString('utf8') : bytes;

/** The last part of a path in either notation, for a file that is given no path of its own. */
export const baseName = (path: string): string => path.slice(path.search(/[^/\\]*$/));
