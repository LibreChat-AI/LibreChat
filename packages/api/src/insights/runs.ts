import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { EventHandler } from '@librechat/agents';
import { onDetachedAgentEnd } from '~/agents/subagentTaskContext';

type Execution = { failed: boolean };

/** Provider retries, handoffs back to an earlier node, and parallel copies of
 * the same saved agent share one use. Never retain model inputs or outputs. */
export function createAgentUsage(record: (id: string, failed: boolean) => void) {
  const started = new Map<string, Execution>();
  const recorded = new Set<string>();
  let last: string | undefined;

  function commit(id: string, failed: boolean) {
    if (recorded.has(id)) return;
    recorded.add(id);
    record(id, failed);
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
        ) {
          if (metadata?.summarization === true || recorded.has(id)) return;
          const execution = { failed: true };
          pending.set(call, execution);
          if (child && onDetachedAgentEnd(id, (failed) => commit(id, failed || execution.failed))) {
            return;
          }
          started.set(id, execution);
          if (!child) last = id;
        },
        handleLLMError(_error: unknown, call: string) {
          settle(call, true);
        },
        handleLLMEnd(_result: unknown, call: string) {
          settle(call, false);
        },
      };
    },
    finish(failed: boolean) {
      for (const [id, execution] of started) {
        commit(id, execution.failed || (failed && last === id));
      }
    },
  };
}

export type AgentUsage = ReturnType<typeof createAgentUsage>;
