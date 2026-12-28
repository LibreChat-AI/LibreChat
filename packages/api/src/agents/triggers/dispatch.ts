import type {
  AgentContinueTriggerEnvelope,
  AgentFireTriggerEnvelope,
  AgentSteerTriggerEnvelope,
  AgentTriggerEnvelope,
} from './envelope';
import { getAgentTriggerIdempotencyKey, parseAgentTriggerEnvelope } from './envelope';

export interface AgentTriggerDispatchContext {
  idempotencyKey: string;
  /** Durable delivery attempt metadata, when dispatched by the queue engine. */
  attempt?: number;
  requeued?: boolean;
  /** An earlier attempt may have started the run, so nothing prepared for it may be given back. */
  inDoubt?: boolean;
  maxAttempts?: number;
  /** Exact queue lease that owns this preparation. */
  deliveryClaimToken?: string;
  completionSettleUntil?: Date;
  requiredWorkerCapability?: string;
  signal?: AbortSignal;
}

export class AgentTriggerDispatchError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTriggerDispatchError';
  }
}

/**
 * Host-owned execution adapters. Each handler must enforce current authorization,
 * limits, persistence, and the supplied idempotency identity before accepting work.
 */
export interface AgentTriggerDispatchHandlers<FireResult, ContinueResult, SteerResult> {
  fire: (
    envelope: AgentFireTriggerEnvelope,
    context: AgentTriggerDispatchContext,
  ) => Promise<FireResult>;
  continue: (
    envelope: AgentContinueTriggerEnvelope,
    context: AgentTriggerDispatchContext,
  ) => Promise<ContinueResult>;
  steer: (
    envelope: AgentSteerTriggerEnvelope,
    context: AgentTriggerDispatchContext,
  ) => Promise<SteerResult>;
}

/** Routes a normalized trigger without coupling its source to an execution transport. */
export function dispatchAgentTrigger<FireResult, ContinueResult, SteerResult>(
  envelope: unknown,
  handlers: AgentTriggerDispatchHandlers<FireResult, ContinueResult, SteerResult>,
  options?: {
    signal?: AbortSignal;
    attempt?: number;
    requeued?: boolean;
    inDoubt?: boolean;
    maxAttempts?: number;
    deliveryClaimToken?: string;
    completionSettleUntil?: Date;
    requiredWorkerCapability?: string;
  },
): Promise<ContinueResult | FireResult | SteerResult> {
  let normalized: AgentTriggerEnvelope;
  try {
    normalized = parseAgentTriggerEnvelope(envelope);
  } catch (error) {
    throw new AgentTriggerDispatchError(error instanceof Error ? error.message : String(error));
  }
  const context: AgentTriggerDispatchContext = {
    idempotencyKey: getAgentTriggerIdempotencyKey(normalized),
    ...(options?.attempt != null && { attempt: options.attempt }),
    ...(options?.requeued && { requeued: true }),
    ...(options?.inDoubt && { inDoubt: true }),
    ...(options?.maxAttempts != null && { maxAttempts: options.maxAttempts }),
    ...(options?.deliveryClaimToken != null && { deliveryClaimToken: options.deliveryClaimToken }),
    ...(options?.requiredWorkerCapability != null && {
      requiredWorkerCapability: options.requiredWorkerCapability,
    }),
    ...(options?.completionSettleUntil != null && {
      completionSettleUntil: options.completionSettleUntil,
    }),
    ...(options?.signal != null && { signal: options.signal }),
  };
  if (normalized.mode === 'fire') {
    return handlers.fire(normalized, context);
  }
  if (normalized.mode === 'continue') {
    return handlers.continue(normalized, context);
  }
  return handlers.steer(normalized, context);
}
