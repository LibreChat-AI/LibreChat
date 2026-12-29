import type {
  AgentExecutionEnrollment,
  AgentExecutionEnrollmentDeps,
  ResumedAgentExecutionIdentity,
} from './lifecycle';
import type { BalanceReservation } from '~/middleware/checkBalance';
import type { ResponseStatus } from '../responses/types';
import type { AgentRunAdmission } from '../balance';
import type { AgentRunEnvelope } from '../envelope';
import type { KeyRunRecord } from '../keyRuns';
import { enrollAgentExecution, enrollResumedAgentExecution } from './lifecycle';
import { withBalanceReservations } from '~/middleware/checkBalance';
import { onOwnAccessRefused } from '~/agents/ownAccess';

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
  /** Says from the start that the answer is stored in the conversation. A turn that stores its
   *  question early says so then, through `announceChat`. */
  writesChat?: boolean;
  retainTerminalPersistence?: true;
  captureTerminalOutcome?: true;
  /** Server-validated journal identity only; never copied from an API request body. */
  resume?: ResumedAgentExecutionIdentity;
  connection?: AgentExecutionConnection;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  /** Persist exact execution identity before any provider/tool work may start. */
  onEnrolled?: (execution: AgentExecutionEnrollment) => void | Promise<void>;
  execute: (execution: AgentExecutionEnrollment, scope: AgentRunScope) => Promise<Result>;
  /** Admits the run against its owner's balance when the run asks, through `scope`. */
  balance?: {
    admit: (params: AgentRunAdmission) => Promise<BalanceReservation | undefined>;
    /** Takes over what the decision that resumed this run holds for it, if anything. */
    takeDecision?: () => Promise<BalanceReservation | undefined>;
  };
  handleExecutionError?: (error: unknown, signal?: AbortSignal) => Result | Promise<Result>;
  beforeSettle?: (
    execution: AgentExecutionEnrollment,
    executionError: unknown,
  ) => void | Promise<void>;
  onSettlementError?: (error: unknown) => void;
  /** Publish terminal output only after provider drain and trailing writes are confirmed.
   *  A status it returns is how the stored reply ended, and the run is recorded as that. */
  afterSettle?: (
    execution: AgentExecutionEnrollment,
    executionError: unknown,
  ) => void | Promise<ResponseStatus | void>;
  /** A durable pause keeps its checkpoint; it is not a terminal journal outcome. */
  afterPause?: (execution: AgentExecutionEnrollment) => void | Promise<void>;
  /** The record of the run an API key started, opened once the provider may start. */
  record?: KeyRunRecord;
  /** Frees what `onEnrolled` opened. Runs once, after settlement, however the run ended. */
  release?: () => Promise<void>;
}

/** What a run asks of its host while it executes. */
export interface AgentRunScope {
  /**
   * Reserves the run's estimated cost against its owner's balance, once the run knows its
   * agent and prompt. Refused with `AgentRunBalanceError`. The hold lasts until the run has
   * settled and its usage is recorded. Does nothing for a run given no balance.
   */
  admitBalance(params: AgentRunAdmission): Promise<void>;
}

type HostedRun<Result> = Omit<ExecuteAgentRunParams<Result>, 'execute' | 'balance' | 'release'> & {
  execute: (execution: AgentExecutionEnrollment) => Promise<Result>;
};

/**
 * Owns admission, cancellation, provider-start fencing, and settlement for a
 * validated Agent run. Protocol implementations own only execution semantics;
 * ingress adapters own transport validation and final rendering.
 */
export function executeAgentRun<Result>(
  { execute, balance, release, ...params }: ExecuteAgentRunParams<Result>,
  deps?: AgentExecutionEnrollmentDeps,
): Promise<Result> {
  // Released after the run settles, which waits for its usage to be recorded.
  return withBalanceReservations((holds) => {
    let taken: BalanceReservation | undefined;
    const scope: AgentRunScope = {
      admitBalance: async (admission) => {
        if (balance && !taken) await holds.track(balance.admit(admission));
      },
    };
    const run = async (execution: AgentExecutionEnrollment): Promise<Result> => {
      // Only the delivery that started the provider gets here, so one that lost that race leaves
      // the hold alone. Taken before anything else, so a run that fails early releases it too.
      if (balance?.takeDecision) taken = await holds.track(balance.takeDecision());
      return execute(execution, scope);
    };
    return hostAgentRun({ ...params, execute: run }, deps);
  }).finally(release);
}

async function hostAgentRun<Result>(
  {
    envelope,
    runId,
    conversationId,
    clientRequestId,
    writesChat,
    retainTerminalPersistence,
    captureTerminalOutcome,
    resume,
    connection,
    isPrincipalActive,
    onEnrolled,
    execute,
    handleExecutionError,
    beforeSettle,
    onSettlementError,
    afterSettle,
    afterPause,
    record,
  }: HostedRun<Result>,
  deps?: AgentExecutionEnrollmentDeps,
): Promise<Result> {
  const agentId = envelope.payload.model;
  let execution: AgentExecutionEnrollment | undefined;
  let executionError: unknown;
  let unchecked: Error | undefined;
  let settlementFailure: unknown;
  let recorded = false;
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
        writesChat,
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
      onOwnAccessRefused((failure) => {
        unchecked ??= failure;
        execution?.abort(failure);
      });
      await onEnrolled?.(execution);
      await execution.beginProviderExecution();
      // A start-rejected duplicate never gets here, so only the run that executes is recorded.
      if (record) {
        recorded = true;
        await record.start();
      }
      const result = await execute(execution);
      /** A caller may have caught the error and gone on. The run still did not finish. */
      if (unchecked) throw unchecked;
      return result;
    } catch (error) {
      executionError = unchecked ?? error;
      if (handleExecutionError != null) {
        return await handleExecutionError(executionError, execution?.signal);
      }
      throw executionError;
    } finally {
      removeCloseListener();
    }
  };
  const outcome = await run().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (execution != null) {
    // Settlement aborts the run's controller as it cleans up, so whether the run itself was
    // stopped is read first.
    const aborted = execution.signal.aborted;
    let status: ResponseStatus | void = undefined;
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
        else status = await afterSettle?.(execution, executionError);
      }
      if (settlementFailure != null) throw settlementFailure;
    } catch (error) {
      // A run whose settlement failed is recorded as failed, even when its provider succeeded.
      executionError ??= error;
      onSettlementError?.(error);
      throw error;
    } finally {
      // Settlement waited for the run's usage writes, so its spend is all counted.
      if (recorded && record) {
        await record.end({
          paused: execution.isPaused,
          aborted,
          error: executionError,
          ...(status && { status }),
        });
      }
    }
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
