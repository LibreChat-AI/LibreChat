import { AsyncLocalStorage } from 'node:async_hooks';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';

/**
 * Detached subagents outlive the parent turn that launched them. This
 * request-local collector lets the shared SDK usage sink recognize those
 * calls without retaining a request object or changing the SDK task-store
 * contract. AsyncLocalStorage follows the detached executor's promise chain
 * and naturally isolates concurrent child tasks.
 */
type Terminal = (failed: boolean) => void;
const detachedUsageStorage = new AsyncLocalStorage<{
  usage: UsageMetadata[];
  agents?: Map<string, Terminal>;
  active?: string;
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
      const context = detachedUsageStorage.getStore();
      if (context?.agents) {
        for (const [invocation, finish] of context.agents) {
          finish(failed && invocation === context.active);
        }
      }
    }
  });
}

/** A background task can finish after the parent stream has already closed. */
export function onDetachedAgentEnd(id: string, finish: Terminal): 'new' | 'updated' | undefined {
  const context = detachedUsageStorage.getStore();
  if (!context) return;
  context.agents ??= new Map();
  const existing = context.agents.has(id);
  context.active = id;
  context.agents.set(id, finish);
  return existing ? 'updated' : 'new';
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
