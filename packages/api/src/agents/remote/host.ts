import { isReservedTenantId, SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import type {
  AgentExecutionEnrollment,
  AgentExecutionEnrollmentDeps,
  AgentProviderStartReceipt,
  ResumedAgentExecutionIdentity,
} from './lifecycle';
import type { AgentRunEnvelope } from '../envelope';
import { enrollAgentExecution, enrollResumedAgentExecution } from './lifecycle';

/** Scope database and cache operations even when the caller has no HTTP middleware. */
function runInRemoteAgentScope<T>(envelope: AgentRunEnvelope, run: () => Promise<T>): Promise<T> {
  const { userId, tenantId } = envelope.principal;
  const current = tenantStorage.getStore();
  if (
    tenantId === SYSTEM_TENANT_ID ||
    isReservedTenantId(tenantId) ||
    (current?.tenantId !== undefined && current.tenantId !== tenantId) ||
    (current?.userId !== undefined && current.userId !== userId)
  ) {
    throw new Error('Remote execution identity does not match the active scope');
  }
  return tenantStorage.run(
    { ...current, userId, tenantId, requestId: current?.requestId ?? envelope.requestId },
    run,
  );
}

/** Each admitted protocol uses its own renderer and releases its run-scoped services on every exit. */
export function createRemoteAgentExecutor<
  Host extends { services: { release?: () => Promise<void> } },
  Result,
>(protocols: {
  [P in AgentRunEnvelope['protocol']]?: (
    envelope: Extract<AgentRunEnvelope, { protocol: P }>,
    host: Host,
  ) => Promise<Result>;
}): (envelope: AgentRunEnvelope, host: Host) => Promise<Result> {
  return async (envelope: AgentRunEnvelope, host: Host): Promise<Result> => {
    try {
      return await runInRemoteAgentScope(envelope, () => {
        if (envelope.protocol === 'chat.completions' && protocols['chat.completions']) {
          return protocols['chat.completions'](envelope, host);
        }
        if (envelope.protocol === 'responses' && protocols.responses) {
          return protocols.responses(envelope, host);
        }
        throw new TypeError('Unsupported remote agent protocol');
      });
    } finally {
      await host.services.release?.();
    }
  };
}

/** Transport connection observed by the execution host for cancellation only. */
export interface AgentExecutionConnection {
  isClosed: () => boolean;
  onClose: (listener: () => void) => () => void;
}

export interface ExecuteAgentRunParams<Result> {
  envelope: AgentRunEnvelope;
  runId: string;
  conversationId: string;
  clientRequestId?: string;
  retainTerminalPersistence?: true;
  captureTerminalOutcome?: true;
  /** Server-validated journal identity only; never copied from an API request body. */
  resume?: ResumedAgentExecutionIdentity;
  connection?: AgentExecutionConnection;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  /** Persist exact execution identity before any provider/tool work may start. */
  onEnrolled?: (execution: AgentExecutionEnrollment) => void | Promise<void>;
  /** Fires only after this attempt has acquired the durable provider-start fence. */
  onProviderStarted?: (
    execution: AgentExecutionEnrollment,
    receipt: AgentProviderStartReceipt,
  ) => void | Promise<void>;
  execute: (execution: AgentExecutionEnrollment) => Promise<Result>;
  handleExecutionError?: (error: unknown, signal?: AbortSignal) => Result | Promise<Result>;
  beforeSettle?: (
    execution: AgentExecutionEnrollment,
    executionError: unknown,
  ) => void | Promise<void>;
  onSettlementError?: (error: unknown) => void;
  /** Publish terminal output only after provider drain and trailing writes are confirmed. */
  afterSettle?: (
    execution: AgentExecutionEnrollment,
    executionError: unknown,
  ) => void | Promise<void>;
  /** A durable pause keeps its checkpoint; it is not a terminal journal outcome. */
  afterPause?: (execution: AgentExecutionEnrollment) => void | Promise<void>;
}

/**
 * Owns admission, cancellation, provider-start fencing, and settlement for a
 * validated Agent run. Protocol implementations own only execution semantics;
 * ingress adapters own transport validation and final rendering.
 */
export async function executeAgentRun<Result>(
  {
    envelope,
    runId,
    conversationId,
    clientRequestId,
    retainTerminalPersistence,
    captureTerminalOutcome,
    resume,
    connection,
    isPrincipalActive,
    onEnrolled,
    onProviderStarted,
    execute,
    handleExecutionError,
    beforeSettle,
    onSettlementError,
    afterSettle,
    afterPause,
  }: ExecuteAgentRunParams<Result>,
  deps?: AgentExecutionEnrollmentDeps,
): Promise<Result> {
  const agentId = envelope.payload.model;
  let execution: AgentExecutionEnrollment | undefined;
  let executionError: unknown;
  let settlementFailure: unknown;
  let responseClosed = connection?.isClosed() ?? false;
  const removeCloseListener =
    connection?.onClose(() => {
      responseClosed = true;
      execution?.abort();
    }) ?? (() => undefined);

  // Capture the provider/renderer outcome; mandatory persistence settles before it escapes.
  const run = async (): Promise<Result> => {
    try {
      const enrollment = {
        runId,
        userId: envelope.principal.userId,
        conversationId,
        agentId,
        protocol: envelope.protocol,
        clientRequestId,
        retainTerminalPersistence,
        captureTerminalOutcome,
        isPrincipalActive,
      };
      execution =
        resume == null
          ? await enrollAgentExecution(enrollment, deps)
          : await enrollResumedAgentExecution(
              { ...enrollment, ...resume, tenantId: envelope.principal.tenantId },
              deps,
            );
      if (responseClosed || connection?.isClosed() === true) {
        execution.abort();
      }
      await onEnrolled?.(execution);
      await execution.beginProviderExecution();
      if (onProviderStarted) {
        const { generationCreatedAt, providerExecutionId } = execution.getPersistenceIdentity();
        await onProviderStarted(execution, {
          runId: execution.runId,
          createdAt: generationCreatedAt,
          providerExecutionId,
        });
        execution.signal.throwIfAborted();
      }
      return await execute(execution);
    } catch (error) {
      executionError = error;
      if (handleExecutionError != null) {
        return await handleExecutionError(error, execution?.signal);
      }
      throw error;
    } finally {
      removeCloseListener();
    }
  };
  const outcome = await run().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (execution != null) {
    try {
      if (execution.ownsSettlement) await beforeSettle?.(execution, executionError);
    } catch (error) {
      executionError ??= error;
      settlementFailure = error;
    }
    try {
      const settled = await execution.settle(executionError);
      settlementFailure ??= settled.persistenceError;
      executionError ??= settled.persistenceError;
      if (execution.ownsSettlement) {
        if (execution.isPaused) await afterPause?.(execution);
        else await afterSettle?.(execution, executionError);
      }
      if (settlementFailure != null) throw settlementFailure;
    } catch (error) {
      onSettlementError?.(error);
      throw error;
    }
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
