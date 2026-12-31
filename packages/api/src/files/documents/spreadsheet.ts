import path from 'node:path';
import { fork } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { spreadsheetParsingSchema } from 'librechat-data-provider';
import type { SpreadsheetParsing } from 'librechat-data-provider';
import type { ChildProcess } from 'node:child_process';
import type { SpreadsheetReply } from './spreadsheet-worker';
import { DocumentReadError, SpreadsheetBusyError } from '../upload/errors';
import { SPREADSHEET_LIMITS, SpreadsheetLimitError } from './workbook';
import { childEnv } from '../../utils/childEnv';

interface QueuedWaiter {
  maxConcurrent: number;
  admit: () => void;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Isolated spreadsheet worker pool with bounded FIFO queueing.
 * Never falls back in-process: `read()` shares neither the API heap nor its event loop.
 */
export function createSpreadsheetParser(
  workerPath: string,
): (
  filePath: string,
  configured?: Partial<SpreadsheetParsing>,
  signal?: AbortSignal,
) => Promise<string> {
  let active = 0;
  const queue: QueuedWaiter[] = [];

  const dispatchNext = (): void => {
    while (queue.length > 0) {
      const nextIndex = queue.findIndex((entry) => active < entry.maxConcurrent);
      if (nextIndex === -1) {
        return;
      }
      const [next] = queue.splice(nextIndex, 1);
      active++;
      next.admit();
    }
  };

  const acquireSlot = (limits: SpreadsheetParsing, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    const eligibleQueued = queue.some((entry) => active < entry.maxConcurrent);
    if (active < limits.maxConcurrent && !eligibleQueued) {
      active++;
      return Promise.resolve();
    }
    if (limits.maxQueued === 0 || limits.queueTimeoutMs === 0 || queue.length >= limits.maxQueued) {
      return Promise.reject(new SpreadsheetBusyError());
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(waitTimer);
        signal?.removeEventListener('abort', onAbort);
      };
      const removeFromQueue = (): void => {
        const index = queue.indexOf(waiter);
        if (index !== -1) {
          queue.splice(index, 1);
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        removeFromQueue();
        cleanup();
        reject(abortReason(signal!));
      };
      const waiter: QueuedWaiter = {
        maxConcurrent: limits.maxConcurrent,
        admit: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
      };
      const waitTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        removeFromQueue();
        cleanup();
        reject(new SpreadsheetBusyError());
      }, limits.queueTimeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  };

  return async (filePath, configured, signal): Promise<string> => {
    const parsed = spreadsheetParsingSchema.safeParse(configured ?? {});
    if (!parsed.success) throw new Error('Spreadsheet processing configuration is invalid.');
    const limits = parsed.data;
    await acquireSlot(limits, signal);
    try {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      const deadline = performance.now() + limits.timeoutMs;
      let worker: ChildProcess;
      try {
        worker = fork(workerPath, [filePath], {
          // Worker-thread resourceLimits are overridden by the parent's V8 flags.
          execArgv: [
            `--max-old-space-size=${SPREADSHEET_LIMITS.heapMb}`,
            '--max-semi-space-size=8',
            '--stack-size=1024',
          ],
          env: childEnv('worker'),
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
      } catch {
        throw new Error('Spreadsheet processing failed.');
      }
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        const closed = new Promise<void>((done) => {
          worker.once('close', () => done());
          worker.once('error', () => {
            if (worker.pid == null) {
              done();
            }
          });
        });
        const finish = async (hasError: boolean, error?: unknown, text?: string): Promise<void> => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          // Kill even synchronous parser stalls. Hold admission until the process is reaped.
          if (worker.pid != null) {
            worker.kill('SIGKILL');
          }
          await closed;
          if (hasError) reject(error);
          else resolve(text ?? '');
        };
        const failed = (): void => {
          void finish(true, new Error('Spreadsheet processing failed.'));
        };
        const onAbort = (): void => {
          void finish(true, abortReason(signal!));
        };
        const timer = setTimeout(
          () => {
            void finish(true, new SpreadsheetLimitError());
          },
          Math.max(0, deadline - performance.now()),
        );
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        worker.on('error', failed);
        worker.once('close', failed);
        worker.once('message', (reply: SpreadsheetReply) => {
          if (performance.now() >= deadline) {
            void finish(true, new SpreadsheetLimitError());
          } else if (!reply.ok) {
            let failure: Error;
            if (reply.limited) {
              failure = new SpreadsheetLimitError();
            } else if (reply.unreadable) {
              failure = new DocumentReadError(reply.unreadable);
            } else {
              failure = new Error('Spreadsheet processing failed.');
            }
            void finish(true, failure);
          } else if (
            typeof reply.text !== 'string' ||
            reply.text.length > SPREADSHEET_LIMITS.outputBytes ||
            Buffer.byteLength(reply.text, 'utf8') > SPREADSHEET_LIMITS.outputBytes
          ) {
            void finish(true, new SpreadsheetLimitError());
          } else {
            void finish(false, undefined, reply.text);
          }
        });
      });
    } finally {
      active--;
      dispatchNext();
    }
  };
}

let parser: ReturnType<typeof createSpreadsheetParser> | undefined;

export function spreadsheetToText(
  file: Pick<Express.Multer.File, 'path'>,
  configured?: Partial<SpreadsheetParsing>,
  signal?: AbortSignal,
): Promise<string> {
  parser ??= createSpreadsheetParser(
    path.join(
      path.dirname(require.resolve('@librechat/api')),
      'files/documents/spreadsheet-worker.cjs',
    ),
  );
  return parser(file.path, configured, signal);
}
