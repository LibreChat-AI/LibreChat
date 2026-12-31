import { AsyncResource } from 'node:async_hooks';

type QueueCallback<T> = (err: unknown, result?: T) => void;

interface QueueItem {
  run: () => Promise<void>;
}

/** Interval in milliseconds to control the rate of API requests (60 req/s). */
const LB_INTERVAL_MS = Math.ceil(1000 / 60);

const state: {
  queue: QueueItem[];
  interval: ReturnType<typeof setInterval> | null;
} = {
  queue: [],
  interval: null,
};

async function execNext(): Promise<void> {
  if (state.queue.length === 0) {
    if (state.interval !== null) {
      clearInterval(state.interval);
      state.interval = null;
    }
    return;
  }

  const next = state.queue.shift();
  if (!next) {
    return;
  }

  await next.run();
}

/**
 * Adds an async function call to the leaky bucket queue while preserving the
 * caller's `AsyncLocalStorage` context across the shared timer tick.
 */
export function LB_QueueAsyncCall<TArgs extends unknown[], TResult>(
  asyncFunc: (...args: TArgs) => Promise<TResult> | TResult,
  args: TArgs,
  callback?: QueueCallback<TResult>,
): void {
  const boundFunc = AsyncResource.bind(asyncFunc);
  const boundCallback = typeof callback === 'function' ? AsyncResource.bind(callback) : undefined;
  state.queue.push({
    run: async () => {
      try {
        const data = await boundFunc(...args);
        boundCallback?.(null, data);
      } catch (error) {
        boundCallback?.(error);
      }
    },
  });

  if (state.interval === null) {
    state.interval = setInterval(execNext, LB_INTERVAL_MS);
  }
}
