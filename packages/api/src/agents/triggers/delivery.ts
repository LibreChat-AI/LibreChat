import { createHash } from 'node:crypto';
import { AGENT_TRIGGER_WORKER_CAPABILITY_FIXED_SCHEDULE_V1 } from '@librechat/data-schemas';
import type { AgentTriggerWait } from '@librechat/data-schemas';
import type { AgentTriggerEnvelope, StoredAgentTriggerEnvelope } from './envelope';
import { getAgentTriggerIdempotencyKey, parseAgentTriggerEnvelope } from './envelope';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { fixedDispatchAnchor } from '../../schedules/dispatch';

export const MAX_AGENT_TRIGGER_ENVELOPE_BYTES: number = 1024 * 1024;
export const AGENT_TRIGGER_COALESCE_WINDOW_MS = 750;
export const MAX_AGENT_TRIGGER_BATCH_BYTES: number = 512 * 1024;
/** Longest window a trusted caller may gather deliveries over: one hour. */
export const MAX_AGENT_TRIGGER_WINDOW_MS: number = 60 * 60 * 1000;

export interface AgentTriggerCoalesceOptions {
  /** Source-defined compatibility class. The host additionally scopes this to
   *  the authenticated binding, source, principal, and ordering lane. */
  key: string;
}

/**
 * Gathers an event subscription's deliveries into one dispatch. The first delivery of a lane
 * under a key waits `ms`; each later one enqueued on the same lane under the same key before
 * that moment joins it, and the window is not extended. A delivery that finds the batch full,
 * dispatched or closed starts the next one.
 */
export interface AgentTriggerWindowOptions {
  /** What the gathered deliveries share. The host adds the principal, source, mode and target. */
  key: string;
  /** How long the first delivery waits, in milliseconds. */
  ms: number;
}

export interface AgentTriggerEnqueueOptions {
  /** Trusted lane override. Matching lanes dispatch strictly in enqueue order. */
  orderingKey?: string;
  /** Delays first eligibility without changing source occurrence time. */
  availableAt?: Date;
  /** Opt-in only for observational bound-child continuations. Actionable,
   *  fenced, approval, HITL, and control deliveries must remain individual. */
  coalesce?: AgentTriggerCoalesceOptions;
  /** In-process callers only, for the deliveries an event subscription matched. No request
   *  field sets it: an outside sender's bound events use `coalesce`. */
  window?: AgentTriggerWindowOptions;
  /** Server-owned capability fence. Deliveries carrying this marker remain
   * invisible to older workers during a rolling deployment. */
  requiredWorkerCapability?: string;
  /** Private liveness lease for process-owned work behind a capability fence. */
  producerLeaseUntil?: Date;
  /** When its run should have started at the latest, should it have to wait for a run process. */
  startBy?: Date;
}

export interface PreparedAgentTriggerDelivery {
  deliveryKey: string;
  fingerprint: string;
  orderingKey: string;
  envelope: StoredAgentTriggerEnvelope;
  user: string;
  tenantId?: string;
  availableAt: Date;
  envelopeBytes: number;
  coalesceKey?: string;
  coalesceFrom?: Date;
  coalesceUntil?: Date;
  /** Persisted rollout marker: keep this bound actor lane queued until the
   *  admitted child turn records an authoritative terminal outcome. */
  awaitTerminalHandling?: boolean;
  requiredWorkerCapability?: string;
  producerLeaseUntil?: Date;
  startBy?: Date;
  /** How long its run may wait to start, for a delivery that waits for a free place. */
  wait?: AgentTriggerWait;
}

export class AgentTriggerDeliveryError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTriggerDeliveryError';
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function requireAvailableAt(value: Date | undefined): Date {
  const availableAt = value ?? new Date();
  if (!(availableAt instanceof Date) || !Number.isFinite(availableAt.getTime())) {
    throw new AgentTriggerDeliveryError('availableAt must be a valid Date');
  }
  return new Date(availableAt);
}

function optionalDate(value: Date | undefined, field: string): Date | undefined {
  if (value == null) {
    return;
  }
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new AgentTriggerDeliveryError(`${field} must be a valid Date`);
  }
  return new Date(value);
}

function coalescingIdentity(
  envelope: AgentTriggerEnvelope,
  options: AgentTriggerCoalesceOptions | undefined,
): string | undefined {
  if (options == null) {
    return undefined;
  }
  const key = options.key.trim();
  if (key.length === 0 || key.length > 128) {
    throw new AgentTriggerDeliveryError('coalesce.key must contain between 1 and 128 characters');
  }
  if (
    envelope.mode !== 'continue' ||
    envelope.target.bindingId == null ||
    envelope.target.sourceKeyId == null
  ) {
    throw new AgentTriggerDeliveryError(
      'Coalescing is supported only for authenticated bound-child continue events',
    );
  }
  return `trigger_batch_${digest([
    envelope.principal.tenantId ?? '',
    envelope.principal.userId,
    envelope.event.source.type,
    envelope.event.source.id,
    envelope.target.agentId,
    envelope.target.conversationId,
    envelope.target.bindingId,
    envelope.target.sourceKeyId,
    key,
  ])}`;
}

function windowIdentity(
  envelope: AgentTriggerEnvelope,
  options: AgentTriggerWindowOptions | undefined,
): string | undefined {
  if (options == null) {
    return undefined;
  }
  const key = options.key.trim();
  if (key.length === 0 || key.length > 128) {
    throw new AgentTriggerDeliveryError('window.key must contain between 1 and 128 characters');
  }
  if (
    !Number.isSafeInteger(options.ms) ||
    options.ms <= 0 ||
    options.ms > MAX_AGENT_TRIGGER_WINDOW_MS
  ) {
    throw new AgentTriggerDeliveryError(
      `window.ms must be an integer between 1 and ${MAX_AGENT_TRIGGER_WINDOW_MS}`,
    );
  }
  if (
    envelope.event.source.type !== SUBSCRIPTION_SOURCE ||
    envelope.mode === 'steer' ||
    (envelope.mode === 'continue' && envelope.target.bindingId != null)
  ) {
    throw new AgentTriggerDeliveryError(
      'A window is supported only for the deliveries an event subscription matched',
    );
  }
  return `trigger_window_${digest([
    envelope.principal.tenantId ?? '',
    envelope.principal.userId,
    envelope.event.source.type,
    envelope.event.source.id,
    envelope.mode,
    envelope.target.agentId,
    envelope.mode === 'continue' ? envelope.target.conversationId : '',
    key,
  ])}`;
}

/** The stored key of a lane its caller named, for one principal's deliveries. */
export function laneKey(
  principal: Pick<AgentTriggerEnvelope['principal'], 'userId' | 'tenantId'>,
  name: string,
): string {
  return `trigger_lane_${digest([principal.tenantId ?? '', principal.userId, ['explicit', name]])}`;
}

function orderingIdentity(
  envelope: AgentTriggerEnvelope,
  configuredKey: string | undefined,
): string {
  if (configuredKey != null) {
    const trimmed = configuredKey.trim();
    if (trimmed.length === 0 || trimmed.length > 256) {
      throw new AgentTriggerDeliveryError('orderingKey must contain between 1 and 256 characters');
    }
    return laneKey(envelope.principal, trimmed);
  }
  const lane = [
    'default',
    envelope.event.source.type,
    envelope.event.source.id,
    envelope.mode,
    envelope.target.agentId,
    envelope.mode === 'fire' ? '' : envelope.target.conversationId,
  ];
  return `trigger_lane_${digest([
    envelope.principal.tenantId ?? '',
    envelope.principal.userId,
    lane,
  ])}`;
}

/**
 * What a repeated delivery is compared by. `requestId` and `receivedAt` identify an ingress
 * attempt, not the logical source-event-to-target delivery: without them a retried ingress can use
 * a fresh request trace, and other content is still found.
 */
export function fingerprintOf(envelope: AgentTriggerEnvelope): string {
  const { requestId: _requestId, receivedAt: _receivedAt, ...durableIdentity } = envelope;
  return digest(durableIdentity);
}

/** Validates, bounds, detaches, and fingerprints one durable source delivery. */
export function prepareAgentTriggerDelivery(
  value: unknown,
  options: AgentTriggerEnqueueOptions = {},
): PreparedAgentTriggerDelivery {
  const envelope = parseAgentTriggerEnvelope(value);
  const fixed = fixedDispatchAnchor(envelope) != null;
  if (fixed && (options.coalesce != null || options.window != null)) {
    throw new AgentTriggerDeliveryError('Fixed schedule deliveries cannot be batched');
  }
  const requiredWorkerCapability = fixed
    ? AGENT_TRIGGER_WORKER_CAPABILITY_FIXED_SCHEDULE_V1
    : options.requiredWorkerCapability;
  const serialized = canonicalJson(envelope);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_AGENT_TRIGGER_ENVELOPE_BYTES) {
    throw new AgentTriggerDeliveryError(
      `Agent trigger envelope exceeds ${MAX_AGENT_TRIGGER_ENVELOPE_BYTES} bytes`,
    );
  }

  const requestedAvailableAt = requireAvailableAt(options.availableAt);
  const producerLeaseUntil = optionalDate(options.producerLeaseUntil, 'producerLeaseUntil');
  const startBy = optionalDate(options.startBy, 'startBy');
  if (producerLeaseUntil != null && options.requiredWorkerCapability == null) {
    throw new AgentTriggerDeliveryError('producerLeaseUntil requires a capability-fenced delivery');
  }
  if (
    envelope.expectedAction != null &&
    (envelope.mode !== 'continue' ||
      envelope.target.bindingId == null ||
      envelope.target.sourceKeyId == null)
  ) {
    throw new AgentTriggerDeliveryError(
      'Expected actions require an authenticated bound-child continue event',
    );
  }
  if (options.coalesce != null && options.window != null) {
    throw new AgentTriggerDeliveryError('A delivery is coalesced or windowed, never both');
  }
  const windowKey = windowIdentity(envelope, options.window);
  const coalesceKey = windowKey ?? coalescingIdentity(envelope, options.coalesce);
  if (coalesceKey != null && envelope.expectedAction != null) {
    throw new AgentTriggerDeliveryError('Expected actions cannot be coalesced');
  }
  if (coalesceKey != null && bytes > MAX_AGENT_TRIGGER_BATCH_BYTES) {
    throw new AgentTriggerDeliveryError(
      `Coalesced agent trigger envelope exceeds ${MAX_AGENT_TRIGGER_BATCH_BYTES} bytes`,
    );
  }
  const coalesceUntil =
    coalesceKey == null
      ? undefined
      : new Date(
          requestedAvailableAt.getTime() + (options.window?.ms ?? AGENT_TRIGGER_COALESCE_WINDOW_MS),
        );
  return {
    deliveryKey: getAgentTriggerIdempotencyKey(envelope),
    fingerprint: fingerprintOf(envelope),
    orderingKey: orderingIdentity(envelope, options.orderingKey),
    envelope,
    user: envelope.principal.userId,
    ...(envelope.principal.tenantId != null && { tenantId: envelope.principal.tenantId }),
    availableAt: coalesceUntil ?? requestedAvailableAt,
    envelopeBytes: bytes,
    ...(requiredWorkerCapability == null ? {} : { requiredWorkerCapability }),
    ...(producerLeaseUntil == null ? {} : { producerLeaseUntil }),
    ...(startBy == null ? {} : { startBy }),
    ...(coalesceKey != null &&
      coalesceUntil != null && {
        coalesceKey,
        coalesceFrom: requestedAvailableAt,
        coalesceUntil,
      }),
  };
}
