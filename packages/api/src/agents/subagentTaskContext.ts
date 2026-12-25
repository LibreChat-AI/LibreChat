import { AsyncLocalStorage } from 'node:async_hooks';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';

/**
 * Detached subagents outlive the parent turn that launched them. This
 * request-local collector lets the shared SDK usage sink recognize those
 * calls without retaining a request object or changing the SDK task-store
 * contract. AsyncLocalStorage follows the detached executor's promise chain
 * and naturally isolates concurrent child tasks.
 */
export type DetachedLifetime = { finish?: (failed: boolean) => void };
const detachedUsageStorage = new AsyncLocalStorage<{
  usage: UsageMetadata[];
  lifetime?: DetachedLifetime;
}>();

export function runWithDetachedSubagentUsage<T>(
  usage: UsageMetadata[],
  run: () => Promise<T>,
): Promise<T> {
  return detachedUsageStorage.run({ usage }, async () => {
    let failed = true;
    try {
      const result = await run();
      failed = false;
      return result;
    } finally {
      detachedUsageStorage.getStore()?.lifetime?.finish?.(failed);
    }
  });
}

/** Self-spawned children can inherit foreground callbacks. Only the async
 * context identifies the task to which a model invocation belongs. */
export function detachedLifetime(): DetachedLifetime | undefined {
  const context = detachedUsageStorage.getStore();
  if (!context) return;
  return (context.lifetime ??= {});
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
