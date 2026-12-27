import { Worker } from 'node:worker_threads';
import type {
  MetafileConverter,
  MetafileConvertOptions,
  MetafileConverterSession,
  MetafileSessionOptions,
} from './metafiles';
import type { EmfWorkerJob, EmfWorkerMessage } from './emf-worker';
import { EMF_HEAP_MB, EMF_MEMORY_BYTES } from './emf-limits';

const CHECK_MS = 5;

/** The most memory this process has held. Unlike the current value, it is known without `/proc`. */
const peakBytes = (): number => process.resourceUsage().maxRSS * 1024;

/** The next message of the thread, or `null` once it fails, is aborted or runs out of time. */
function next(
  thread: Worker,
  { timeoutMs, signal }: Pick<MetafileSessionOptions, 'timeoutMs' | 'signal'>,
): Promise<EmfWorkerMessage | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (message: EmfWorkerMessage | null): void => {
      clearTimeout(timer);
      thread.off('message', settle);
      thread.off('error', fail);
      thread.off('exit', fail);
      signal?.removeEventListener('abort', fail);
      resolve(message);
    };
    const fail = (): void => settle(null);
    if (timeoutMs !== undefined) {
      timer = setTimeout(fail, timeoutMs);
    }
    thread.once('message', settle);
    thread.once('error', fail);
    thread.once('exit', fail);
    signal?.addEventListener('abort', fail, { once: true });
    if (signal?.aborted) {
      fail();
    }
  });
}

/**
 * Converts EMF/WMF pictures on a thread, for a process made for one file that may not start
 * others. A picture that takes too much time or memory costs its thread; the next one gets a new
 * thread. The heap limit has no effect in a process started with a heap limit of its own.
 */
export function createThreadMetafileConverter(threadPath: string): MetafileConverter {
  const openSession = async (
    options: MetafileSessionOptions = {},
  ): Promise<MetafileConverterSession | null> => {
    const thread = new Worker(threadPath, {
      resourceLimits: { maxOldGenerationSizeMb: EMF_HEAP_MB },
    });
    let alive = true;
    const close = async (): Promise<void> => {
      alive = false;
      await thread.terminate();
    };
    /* An `error` with no listener would end the process. */
    thread.on('error', () => (alive = false));
    if ((await next(thread, options)) === null) {
      await close();
      return null;
    }
    return {
      get alive(): boolean {
        return alive;
      },
      close,
      async toSvg(
        bytes: ArrayBuffer,
        {
          idPrefix,
          maxRecords,
          maxCanvasDimension,
          maxSvgBytes,
          ...limits
        }: MetafileConvertOptions,
      ): Promise<string | null> {
        if (!alive) {
          return null;
        }
        const limitBytes = peakBytes() + EMF_MEMORY_BYTES;
        const watch = setInterval(() => {
          if (peakBytes() > limitBytes) {
            clearInterval(watch);
            void close();
          }
        }, CHECK_MS);
        const reply = next(thread, limits);
        thread.postMessage({
          bytes,
          idPrefix,
          maxRecords,
          maxCanvasDimension,
          maxSvgBytes,
        } satisfies EmfWorkerJob);
        const message = await reply;
        clearInterval(watch);
        if (message === null) {
          await close();
          return null;
        }
        return 'svg' in message ? message.svg : null;
      },
    };
  };

  return {
    openSession,
    async toSvg(bytes, options) {
      const session = await openSession({
        timeoutMs: options.startupTimeoutMs,
        signal: options.signal,
      });
      try {
        return (await session?.toSvg(bytes, options)) ?? null;
      } finally {
        await session?.close();
      }
    },
  };
}
