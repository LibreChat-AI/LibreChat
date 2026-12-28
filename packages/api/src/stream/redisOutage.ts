export interface RedisFinalizationRecovery {
  readonly timeoutMs: number;
  deadline?: number;
}

export function isRedisOutage(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'MaxRetriesPerRequestError' ||
      /^(?:Reached the max retries per request limit|Connection is closed|Stream isn't writeable|Cluster isn't ready|None of startup nodes is available|Failed to refresh slots cache|(?:READONLY|CLUSTERDOWN|MASTERDOWN|LOADING|TRYAGAIN)\b)/.test(
        error.message,
      ) ||
      ('code' in error &&
        (error.code === 'ECONNRESET' ||
          error.code === 'ECONNREFUSED' ||
          error.code === 'ETIMEDOUT' ||
          error.code === 'EPIPE')))
  );
}

/** Share one retry window across phases without timing out in-flight Redis commands.
 * Each phase gets its first attempt even after expiry, so a writable Redis can still accept a drain. */
export async function retryRedisFinalization<T>(
  recovery: RedisFinalizationRecovery | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (recovery == null || recovery.timeoutMs === 0) return run();
  let delay = 100;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!isRedisOutage(error)) throw error;
      const now = performance.now();
      const deadline = (recovery.deadline ??= now + recovery.timeoutMs);
      const wait = delay - Math.random() * delay * 0.25;
      if (now + wait >= deadline) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      if (performance.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 1_000);
    }
  }
}

export const REDIS_STREAM_INTERRUPTED: Error = new Error('Generation interrupted');

export function isRedisStreamInterrupted(signal: AbortSignal): boolean {
  return signal.reason === REDIS_STREAM_INTERRUPTED;
}

/**
 * Whether a failed terminal claim means Redis lost the job (empty restart) or is unreachable,
 * rather than another owner (Stop, replacement, approval takeover, or prior completion) holding
 * or having ended it.
 */
export async function isGenerationJobLost(
  jobs: {
    isRedis?: boolean;
    getJobStore?: () => { getJob: (streamId: string) => Promise<unknown> } | undefined;
  },
  streamId: string,
  error?: unknown,
): Promise<boolean> {
  if (!jobs.isRedis) return false;
  if (error != null) return isRedisOutage(error);
  try {
    const store = jobs.getJobStore?.();
    if (!store) return false;
    return (await store.getJob(streamId)) == null;
  } catch (readError) {
    return isRedisOutage(readError);
  }
}
