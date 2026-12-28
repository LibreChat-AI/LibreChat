import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { HostModelServiceError } from '@librechat/agents';
import { ensureHandler } from '@langchain/core/callbacks/manager';
import type { BaseCallbackHandler, CallbackHandlerMethods } from '@langchain/core/callbacks/base';
import type { HostModelLifecycle, RemoteModelAttempt } from '@librechat/agents/runtime';
import type { Callbacks } from '@langchain/core/callbacks/manager';
import type { InitialModelBoundAdmissionCallback } from '../../middleware/modelBoundContent';
import { isContentFilterError } from '../../middleware/contentFilter';

const modelAttemptSchema: z.ZodType<RemoteModelAttempt> = z
  .object({ nodeId: z.string().uuid(), modelId: z.string().uuid() })
  .strict();
const nodeEndSchema = z.object({ nodeId: z.string().uuid(), completed: z.boolean() }).strict();
const blocked = () => new HostModelServiceError('blocked');

/** Run each iterator operation inside its scope; constructing an async generator does not enter it. */
async function* scopedStream<T, C>(
  storage: AsyncLocalStorage<C>,
  context: C,
  source: () => AsyncIterable<T>,
): AsyncGenerator<T> {
  const iterator = storage.run(context, () => source()[Symbol.asyncIterator]());
  try {
    for (;;) {
      const next = await storage.run(context, () => iterator.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await storage.run(context, () => iterator.return?.());
  }
}

type Attempt = { nodeId: string; nativeIds: Set<string> };
export interface HostAdmission extends HostModelLifecycle {
  attach(callbacks: Callbacks | readonly InitialModelBoundAdmissionCallback[] | undefined): boolean;
  wrapCallbacks(callbacks: Callbacks | undefined): Callbacks;
}

/** Reuse the host's admission callbacks; worker completion cannot substitute for a successful native call. */
export function createHostModelLifecycle(agentId: string, maxEntries: number): HostAdmission {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 16 || maxEntries > 65536) throw blocked();
  const storage = new AsyncLocalStorage<Attempt>();
  const nodes = new Map<string, { pending: number; successful: boolean }>();
  const usedNodes = new Set<string>();
  const usedModels = new Set<string>();
  let initial: InitialModelBoundAdmissionCallback | undefined;
  let attached = false;
  let disposed = false;
  let policyFailure: Error | undefined;
  let admitted = false;
  const metadata = { agentId, langgraph_node: `agent=${agentId}` };
  const begin = (context: RemoteModelAttempt | undefined): Attempt | undefined => {
    if (disposed || policyFailure) throw policyFailure ?? blocked();
    if (!initial || admitted) return undefined;
    if (!context) throw blocked();
    const { nodeId, modelId } = modelAttemptSchema.parse(context);
    if (usedModels.has(modelId) || usedModels.size >= maxEntries) throw blocked();
    let node = nodes.get(nodeId);
    // This bridge admits one starting root. Parallel/child composition needs its own ownership contract.
    if ((nodes.size > 0 && !node) || (node && node.pending > 0)) throw blocked();
    if (!node) {
      if (usedNodes.has(nodeId) || usedNodes.size >= maxEntries) throw blocked();
      usedNodes.add(nodeId);
      node = { pending: 0, successful: false };
      nodes.set(nodeId, node);
      initial.handleChainStart(
        undefined,
        {},
        nodeId,
        undefined,
        undefined,
        metadata,
        undefined,
        metadata.langgraph_node,
      );
    }
    usedModels.add(modelId);
    node.pending++;
    return { nodeId, nativeIds: new Set() };
  };
  const finish = (attempt: Attempt | undefined, successful: boolean) => {
    if (!attempt || disposed) return;
    const node = nodes.get(attempt.nodeId);
    if (!node) throw blocked();
    node.pending--;
    node.successful ||= successful && attempt.nativeIds.size > 0;
    for (const id of attempt.nativeIds) {
      if (successful) initial?.handleLLMEnd({}, id);
      else initial?.handleLLMError(blocked(), id);
    }
  };
  const translate: NonNullable<CallbackHandlerMethods['handleChatModelStart']> = (...args) => {
    const context = storage.getStore();
    if (!initial || admitted) return;
    if (!context || disposed) throw blocked();
    const runId = args[2];
    if (!context.nativeIds.has(runId) && context.nativeIds.size >= maxEntries) throw blocked();
    context.nativeIds.add(runId);
    initial.handleChatModelStart(
      undefined,
      [],
      runId,
      context.nodeId,
      undefined,
      undefined,
      metadata,
    );
  };
  const wrap = (handler: BaseCallbackHandler | CallbackHandlerMethods) => {
    if (!('name' in handler) || handler.name !== 'librechat-model-bound-content-filter')
      return handler;
    return ensureHandler({
      name: handler.name,
      raiseError: true,
      awaitHandlers: true,
      handleChatModelStart: async (...args) => {
        try {
          if (disposed || policyFailure) throw policyFailure ?? blocked();
          if (!initial || admitted) return await handler.handleChatModelStart?.(...args);
          translate(...args);
          const context = storage.getStore();
          if (!context) throw blocked();
          return await handler.handleChatModelStart?.(
            args[0],
            args[1],
            args[2],
            context.nodeId,
            args[4],
            args[5],
            metadata,
          );
        } catch (error) {
          if (isContentFilterError(error)) policyFailure ??= error;
          throw error;
        }
      },
    });
  };
  return {
    maxEntries,
    failure: () => policyFailure,
    attach(callbacks) {
      if (attached || disposed) throw blocked();
      attached = true;
      const matches = (
        callbacks && 'handlers' in callbacks ? callbacks.handlers : (callbacks ?? [])
      ).filter(
        (handler) =>
          'name' in handler && handler.name === 'librechat-initial-model-bound-admission',
      );
      if (matches.length > 1) throw blocked();
      const candidate = matches[0];
      if (candidate) {
        for (const name of [
          'handleChainStart',
          'handleChatModelStart',
          'handleLLMEnd',
          'handleLLMError',
          'handleChainEnd',
          'handleChainError',
        ] as const)
          if (typeof candidate[name] !== 'function') throw blocked();
        initial = candidate as InitialModelBoundAdmissionCallback;
      }
      return initial != null;
    },
    wrapCallbacks(callbacks) {
      const observer = ensureHandler({
        name: 'librechat-host-model-admission',
        raiseError: true,
        awaitHandlers: true,
        handleChatModelStart: translate,
      });
      if (!callbacks || Array.isArray(callbacks)) return [...(callbacks ?? []).map(wrap), observer];
      const manager = callbacks.copy();
      manager.handlers = manager.handlers.map((handler) => ensureHandler(wrap(handler)));
      manager.inheritableHandlers = manager.inheritableHandlers.map((handler) =>
        ensureHandler(wrap(handler)),
      );
      manager.addHandler(observer, true);
      return manager;
    },
    async invoke(context, operation) {
      const attempt = begin(context);
      let successful = false;
      try {
        const value = attempt ? await storage.run(attempt, operation) : await operation();
        successful = true;
        return value;
      } finally {
        finish(attempt, successful);
      }
    },
    async *stream(context, operation) {
      const attempt = begin(context);
      let successful = false;
      try {
        yield* attempt ? scopedStream(storage, attempt, operation) : operation();
        successful = true;
      } finally {
        finish(attempt, successful);
      }
    },
    end(data) {
      if (!initial || disposed || policyFailure) throw policyFailure ?? blocked();
      const { nodeId, completed } = nodeEndSchema.parse(data);
      const node = nodes.get(nodeId);
      if (!node || node.pending !== 0) throw blocked();
      nodes.delete(nodeId);
      if (completed && node.successful) initial.handleChainEnd({ messages: [{}] }, nodeId);
      else initial.handleChainError(blocked(), nodeId);
      admitted = initial.isAdmitted?.() === true;
      if (admitted) {
        usedModels.clear();
        usedNodes.clear();
      }
      return admitted;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const nodeId of nodes.keys()) initial?.handleChainError(blocked(), nodeId);
      // Also rejects private admission when failure preceded the first native call.
      initial?.handleChainError(blocked(), 'remote-execution');
      nodes.clear();
      usedModels.clear();
      usedNodes.clear();
    },
  };
}
