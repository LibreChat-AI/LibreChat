import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { EventHandler } from '@librechat/agents';
import { onDetachedAgentEnd } from '~/agents/subagentTaskContext';

type Execution = { failed: boolean };

/** Provider retries, handoffs back to an earlier node, and parallel copies of
 * the same saved agent share one use. Never retain model inputs or outputs. */
export function createAgentUsage(record: (id: string, failed: boolean) => void) {
  const started = new Map<string, Execution>();
  const recorded = new Set<string>();
  const detached = new Map<string, { pending: number; failed: boolean }>();
  let finished = false;
  let last: string | undefined;

  function commit(id: string, failed: boolean) {
    const tasks = detached.get(id);
    if (!finished || tasks?.pending || recorded.has(id)) return;
    recorded.add(id);
    record(id, failed || tasks?.failed === true);
  }

  return {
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
              const execution = started.get(id);
              if (execution && phase === 'error') execution.failed = true;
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
          _parent?: string,
          _params?: unknown,
          _tags?: string[],
          metadata?: Record<string, unknown>,
        ): void {
          if (metadata?.summarization === true || recorded.has(id)) return;
          const execution = { failed: true };
          pending.set(call, execution);
          if (child) {
            const tasks = detached.get(id) ?? { pending: 0, failed: false };
            const task = onDetachedAgentEnd(id, (failed) => {
              tasks.pending--;
              tasks.failed ||= failed || execution.failed;
              commit(id, started.get(id)?.failed === true);
            });
            if (task) {
              if (task === 'new') tasks.pending++;
              detached.set(id, tasks);
              return;
            }
          }
          started.set(id, execution);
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
      for (const [id, execution] of started) {
        execution.failed ||= failed && last === id;
        commit(id, execution.failed);
      }
      for (const id of detached.keys()) commit(id, false);
    },
  };
}

export type AgentUsage = ReturnType<typeof createAgentUsage>;
