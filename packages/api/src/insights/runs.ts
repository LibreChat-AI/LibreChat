import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { EventHandler } from '@librechat/agents';
import { onDetachedAgentEnd } from '~/agents/subagentTaskContext';

type Execution = { failed: boolean };

/** Provider retries, handoffs back to an earlier node, and parallel copies of
 * the same saved agent share one use. Never retain model inputs or outputs. */
export function createAgentUsage(record: (id: string, failed: boolean) => void) {
  const started = new Map<string, Map<string, Execution>>();
  const failures = new Set<string>();
  const recorded = new Set<string>();
  const detached = new Map<string, { pending: number; failed: boolean }>();
  let finished = false;
  const dispatched = new Map<string | undefined, number>();
  let last: string | undefined;

  function commit(id: string) {
    const tasks = detached.get(id);
    if (
      !finished ||
      dispatched.has(undefined) ||
      dispatched.has(id) ||
      tasks?.pending ||
      recorded.has(id)
    )
      return;
    recorded.add(id);
    record(id, failures.has(id) || tasks?.failed === true);
  }

  function flush() {
    if (!finished || dispatched.has(undefined)) return;
    for (const id of started.keys()) commit(id);
    for (const id of detached.keys()) commit(id);
  }

  return {
    // Registration and thread preparation can outlive the parent. Until
    // preparation ends we do not know which saved graph members will run.
    hold(runtimeId?: string): () => void {
      const id = runtimeId ? stripAgentIdSuffix(runtimeId) : undefined;
      dispatched.set(id, (dispatched.get(id) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (dispatched.get(id) ?? 1) - 1;
        if (remaining > 0) {
          dispatched.set(id, remaining);
          return;
        }
        dispatched.delete(id);
        if (!id) flush();
        else if (started.has(id) || detached.has(id)) commit(id);
      };
    },
    sdk(runtimeId: string): void {
      if (isEphemeralAgentId(runtimeId)) return;
      last = stripAgentIdSuffix(runtimeId);
      started.set(last, new Map());
    },
    children(next?: EventHandler): EventHandler {
      const members = new Map<string, string>();
      return {
        handle(event, data, metadata, graph) {
          if (data && 'subagentRunId' in data && 'subagentAgentId' in data) {
            const { subagentRunId, subagentAgentId, memberAgentId, phase } = data;
            if (memberAgentId) members.set(subagentRunId, memberAgentId);
            if (phase === 'error' || phase === 'stop') {
              const id = stripAgentIdSuffix(members.get(subagentRunId) ?? subagentAgentId);
              members.delete(subagentRunId);
              if (phase === 'error' && (started.has(id) || detached.has(id))) failures.add(id);
            }
          }
          return next?.handle(event, data, metadata, graph);
        },
      };
    },
    callback(runtimeId: string, child: boolean) {
      if (isEphemeralAgentId(runtimeId)) return;
      const id = stripAgentIdSuffix(runtimeId);
      const pending = new Map<string, Execution>();
      function settle(call: string, failed: boolean) {
        const execution = pending.get(call);
        if (!execution) return;
        pending.delete(call);
        execution.failed = failed;
      }
      return {
        name: 'librechat-agent-usage',
        awaitHandlers: true,
        handleChatModelStart(
          _model: unknown,
          _messages: unknown,
          call: string,
          parent?: string,
          _params?: unknown,
          _tags?: string[],
          metadata?: Record<string, unknown>,
        ): void {
          if (metadata?.summarization === true || recorded.has(id)) return;
          const execution = { failed: true };
          pending.set(call, execution);
          // A self-spawn can inherit the parent's callback. Only the task
          // context identifies whether this call has a detached lifetime.
          const invocation = JSON.stringify([runtimeId, parent]);
          const task = onDetachedAgentEnd(invocation, (failed) => {
            const tasks = detached.get(id)!;
            tasks.pending--;
            tasks.failed ||= failed || execution.failed;
            commit(id);
          });
          if (task) {
            if (task === 'new') {
              const tasks = detached.get(id) ?? { pending: 0, failed: false };
              tasks.pending++;
              detached.set(id, tasks);
            }
            return;
          }
          // A retry replaces the previous model attempt for this invocation.
          // Concurrent foreground children have distinct parent runs.
          const invocations = started.get(id) ?? new Map<string, Execution>();
          invocations.set(child ? invocation : runtimeId, execution);
          started.set(id, invocations);
          if (!child) last = id;
        },
        handleLLMError(_error: unknown, call: string): void {
          settle(call, true);
        },
        handleLLMEnd(_result: unknown, call: string): void {
          settle(call, false);
        },
      };
    },
    finish(failed: boolean): void {
      if (finished) return;
      finished = true;
      if (failed && last) failures.add(last);
      for (const [id, invocations] of started) {
        for (const execution of invocations.values()) {
          if (execution.failed) failures.add(id);
        }
      }
      flush();
    },
  };
}

export type AgentUsage = ReturnType<typeof createAgentUsage>;
