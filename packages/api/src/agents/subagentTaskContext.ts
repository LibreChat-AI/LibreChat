import { AsyncLocalStorage } from 'node:async_hooks';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import { isRunStopError } from '~/insights/stop';

/**
 * Detached subagents outlive the parent turn that launched them. This
 * request-local collector lets the shared SDK usage sink recognize those
 * calls without retaining a request object or changing the SDK task-store
 * contract. AsyncLocalStorage follows the detached executor's promise chain
 * and naturally isolates concurrent child tasks.
 */
export type DetachedLifetime = {
  finish?: (failed: boolean, stopped?: boolean) => void;
  signal?: AbortSignal;
};
const detachedUsageStorage = new AsyncLocalStorage<{
  usage: UsageMetadata[];
  signal?: AbortSignal;
  lifetime?: DetachedLifetime;
}>();

export function runWithDetachedSubagentUsage<T>(
  usage: UsageMetadata[],
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return detachedUsageStorage.run({ usage, signal }, async () => {
    let failed = true;
    let stopped = false;
    try {
      const result = await run();
      failed = false;
      return result;
    } catch (error) {
      stopped = isRunStopError(error, signal);
      failed = !stopped;
      throw error;
    } finally {
      detachedUsageStorage.getStore()?.lifetime?.finish?.(failed, stopped);
    }
  });
}

/** Self-spawned children can inherit foreground callbacks. Only the async
 * context identifies the task to which a model invocation belongs. */
export function detachedLifetime(): DetachedLifetime | undefined {
  const context = detachedUsageStorage.getStore();
  if (!context) return;
  return (context.lifetime ??= { signal: context.signal });
}

/** Records one detached usage item and reports whether a task context owned it. */
export function collectDetachedSubagentUsage(usage: UsageMetadata): boolean {
  const collector = detachedUsageStorage.getStore();
  if (collector == null) {
    return false;
  }
  collector.usage.push(usage);
  return true;
}
