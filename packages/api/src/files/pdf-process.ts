import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { PdfPageCountLimits } from 'librechat-data-provider';
import { createConcurrencyLimiter } from '~/utils/promise';
import { runGuardedEncode } from './encode/memoryGuard';
import { DocumentServiceError } from './upload/errors';
import { childEnv } from '~/utils/childEnv';

// Page counting is validation only. Keep its CPU and V8 heap off the request
// process. A single parser slot is a process-wide invariant so user PDFs cannot
// occupy multiple shared encoding slots or run multiple parser heaps at once.
const limit = createConcurrencyLimiter(1);
const MAX_OUTPUT_BYTES = 16;
const MEMORY_CHECK_MS = 25;

/**
 * @returns The page count, or `null` when the PDF cannot be read within its memory.
 * @throws {DocumentServiceError} when the time ran out or the process did not start, neither of which
 * says anything about the PDF.
 */
export function parsePdfInProcess(
  input: Buffer,
  { timeoutMs, maxMemoryMiB }: PdfPageCountLimits,
): Promise<number | null> {
  return limit(() =>
    runGuardedEncode(
      input.length,
      () =>
        new Promise<number | null>((resolve, reject) => {
          const path = join(
            __dirname,
            __filename.endsWith('.ts') ? 'pdf-parser.cts' : 'files/pdf-parser.cjs',
          );
          const child = spawn(
            process.execPath,
            [`--max-old-space-size=${Math.floor(maxMemoryMiB / 2)}`, path],
            {
              stdio: ['pipe', 'pipe', 'ignore'],
              env: childEnv('worker'),
              windowsHide: true,
            },
          );
          let output = '';
          let stopped = false;
          let closed = false;
          let failure: DocumentServiceError | undefined;
          let monitor: ReturnType<typeof setTimeout> | undefined;
          const stop = (reason?: DocumentServiceError) => {
            if (stopped || closed) return;
            stopped = true;
            failure = reason;
            if (child.pid != null) child.kill('SIGKILL');
          };
          const timer = setTimeout(() => stop(new DocumentServiceError('BUSY')), timeoutMs);
          const checkMemory = async () => {
            if (stopped || closed) return;
            // On Linux, also check RSS so decoded streams and native allocations
            // outside the V8 heap count against the parser's memory budget.
            const status = await readFile(`/proc/${child.pid}/status`, 'utf8').catch(() => null);
            if (stopped || closed || status === null) return;
            const rss = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]);
            if (rss > maxMemoryMiB * 1024) {
              stop();
              return;
            }
            monitor = setTimeout(() => void checkMemory(), MEMORY_CHECK_MS);
          };
          if (process.platform === 'linux' && child.pid != null) {
            monitor = setTimeout(() => void checkMemory(), MEMORY_CHECK_MS);
          }
          child.stdin.on('error', () => stop());
          child.stdout.on('error', () => stop());
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            if (stopped) return;
            output += chunk;
            if (output.length > MAX_OUTPUT_BYTES) {
              stop();
            }
          });
          child.once('error', () => stop(new DocumentServiceError('UNAVAILABLE')));
          child.once('close', (code) => {
            closed = true;
            clearTimeout(timer);
            clearTimeout(monitor);
            if (failure) {
              reject(failure);
              return;
            }
            const pages = Number(output);
            resolve(
              !stopped && code === 0 && /^\d+$/.test(output) && Number.isSafeInteger(pages)
                ? pages
                : null,
            );
          });
          child.stdin.end(input);
        }),
    ),
  );
}
