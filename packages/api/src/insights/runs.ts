import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { EventHandler } from '@librechat/agents';
import type { DetachedLifetime } from '~/agents/subagentTaskContext';
import { detachedLifetime } from '~/agents/subagentTaskContext';

type Execution = { id: string; failed: boolean };
type Graph = { attempts: Map<string, Execution>; active?: string };

/** A user turn includes its detached descendants. Each graph settles its own
 * attempts before the turn publishes a single result per saved agent. */
export function createAgentUsage(record: (id: string, failed: boolean) => void) {
  const started = new Set<string>();
  const failures = new Set<string>();
  const foreground: Graph = { attempts: new Map() };
  const detached = new WeakMap<DetachedLifetime, Graph>();
  let finished = false;
  let published = false;
  let pendingTasks = 0;

  function settleGraph(graph: Graph, failed: boolean) {
    let providerFailed = false;
    for (const attempt of graph.attempts.values()) {
      if (!attempt.failed) continue;
      failures.add(attempt.id);
      providerFailed = true;
    }
    // A provider error already names the failed invocation, even when a
    // parallel sibling started later. Only unassigned graph failures (such
    // as a failure after inference) belong to the active graph member.
    if (failed && !providerFailed && graph.active) failures.add(graph.active);
  }

  function flush() {
    if (!finished || pendingTasks || published) return;
    published = true;
    for (const id of started) record(id, failures.has(id));
  }

  function reserve(): () => void {
    pendingTasks++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pendingTasks--;
      flush();
    };
  }

  function current(): Graph {
    const lifetime = detachedLifetime();
    if (!lifetime) return foreground;
    const existing = detached.get(lifetime);
    if (existing) return existing;
    const graph: Graph = { attempts: new Map() };
    detached.set(lifetime, graph);
    const release = reserve();
    lifetime.finish = (failed) => {
      settleGraph(graph, failed);
      release();
    };
    return graph;
  }

  return {
    // Even an ordinary child can introduce new descendants after the parent
    // closes. Reserve the entire turn before asynchronous thread preparation.
    hold(): () => void {
      return reserve();
    },
    /** A failure of the run is its own, so a child never becomes the active member. */
    sdk(runtimeId: string, child = false): void {
      if (isEphemeralAgentId(runtimeId)) return;
      const id = stripAgentIdSuffix(runtimeId);
      started.add(id);
      if (!child) current().active = id;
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
              if (phase === 'error' && started.has(id)) failures.add(id);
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
        name: 'librechat-agent-usage' as const,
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
          if (metadata?.summarization === true || published) return;
          const graph = current();
          const execution = { id, failed: true };
          started.add(id);
          pending.set(call, execution);
          // Retries replace a previous attempt in this invocation. Parallel
          // child copies have independent parents within the same graph.
          const nested = child || graph !== foreground;
          const invocation = nested ? JSON.stringify([runtimeId, parent]) : runtimeId;
          graph.attempts.set(invocation, execution);
          if (!child || graph !== foreground) graph.active = id;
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
      settleGraph(foreground, failed);
      flush();
    },
  };
}

export type AgentUsage = ReturnType<typeof createAgentUsage>;
