import type {
  AgentContinueTriggerEnvelope,
  AgentTriggerEnvelope,
  AgentTriggerEvent,
} from './envelope';
import type { JsonValue } from '../json';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { AgentTriggerDispatchError } from './dispatch';
import { parseAgentTriggerEnvelope } from './envelope';

interface AgentTriggerBatchDelivery {
  deliveryKey: string;
  envelope: unknown;
}

interface StructuredBatchEvent {
  deliveryId: string;
  event: AgentTriggerEvent;
  input: string;
}

function requireCompatible(
  root: AgentContinueTriggerEnvelope,
  candidate: AgentContinueTriggerEnvelope,
): void {
  const compatible =
    candidate.principal.userId === root.principal.userId &&
    candidate.principal.tenantId === root.principal.tenantId &&
    candidate.target.agentId === root.target.agentId &&
    candidate.target.conversationId === root.target.conversationId &&
    candidate.target.bindingId === root.target.bindingId &&
    candidate.target.sourceKeyId === root.target.sourceKeyId &&
    candidate.event.source.id === root.event.source.id &&
    candidate.event.source.type === root.event.source.type;
  if (!compatible) {
    throw new AgentTriggerDispatchError('Coalesced agent events do not share one bound child');
  }
}

function compareEvents(
  left: { deliveryKey: string; envelope: AgentTriggerEnvelope },
  right: { deliveryKey: string; envelope: AgentTriggerEnvelope },
): number {
  return (
    left.envelope.event.occurredAt - right.envelope.event.occurredAt ||
    left.envelope.receivedAt - right.envelope.receivedAt ||
    left.envelope.event.id.localeCompare(right.envelope.event.id) ||
    left.deliveryKey.localeCompare(right.deliveryKey)
  );
}

/** True for the root of the deliveries an event subscription's window gathered. */
function windowed(root: AgentTriggerEnvelope): boolean {
  return (
    root.event.source.type === SUBSCRIPTION_SOURCE &&
    (root.mode === 'fire' || (root.mode === 'continue' && root.target.bindingId == null))
  );
}

/** Where a turn lands and what it asks: everything the gathered deliveries must share. */
function destination(envelope: AgentTriggerEnvelope): string {
  return JSON.stringify([
    envelope.mode,
    envelope.principal.userId,
    envelope.principal.tenantId ?? '',
    envelope.target.agentId,
    envelope.mode === 'fire' ? '' : envelope.target.conversationId,
    envelope.event.source.type,
    envelope.event.source.id,
    envelope.input,
    envelope.mode === 'fire' ? (envelope.run ?? null) : null,
  ]);
}

/**
 * One turn for the deliveries a subscription's window gathered. The turn is the root's: its
 * delivery id, its event and its prompt, so the run it starts is recorded under the root's
 * delivery key alone. The other events ride in the root's payload as `more`, oldest first,
 * each as the router wrote it; nothing of them is put into the prompt.
 */
function gather(
  root: AgentTriggerEnvelope,
  members: AgentTriggerBatchDelivery[],
): AgentTriggerEnvelope {
  const payload = root.event.payload;
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AgentTriggerDispatchError('A windowed agent event carries no payload to extend');
  }
  const lands = destination(root);
  const others = members.map((member) => {
    const envelope = parseAgentTriggerEnvelope(member.envelope);
    if (destination(envelope) !== lands) {
      throw new AgentTriggerDispatchError('Windowed agent events do not share one destination');
    }
    return { deliveryKey: member.deliveryKey, envelope };
  });
  others.sort(compareEvents);
  const more: JsonValue[] = [];
  for (const { envelope } of others) {
    if (envelope.event.payload !== undefined) more.push(envelope.event.payload);
  }
  return { ...root, event: { ...root.event, payload: { ...payload, more } } };
}

/** Builds one deterministic, structured model turn while retaining every source event. */
export function createAgentTriggerBatchEnvelope(
  rootDelivery: AgentTriggerBatchDelivery,
  members: AgentTriggerBatchDelivery[],
): AgentTriggerEnvelope {
  const parsedRoot = parseAgentTriggerEnvelope(rootDelivery.envelope);
  if (windowed(parsedRoot)) {
    return gather(parsedRoot, members);
  }
  if (
    parsedRoot.mode !== 'continue' ||
    parsedRoot.target.bindingId == null ||
    parsedRoot.target.sourceKeyId == null
  ) {
    throw new AgentTriggerDispatchError('Only bound child continuations can be coalesced');
  }
  const deliveries = [{ deliveryKey: rootDelivery.deliveryKey, envelope: parsedRoot }];
  for (const member of members) {
    const envelope = parseAgentTriggerEnvelope(member.envelope);
    if (envelope.mode !== 'continue') {
      throw new AgentTriggerDispatchError('Only continue events can belong to a trigger batch');
    }
    requireCompatible(parsedRoot, envelope);
    deliveries.push({ deliveryKey: member.deliveryKey, envelope });
  }
  deliveries.sort(compareEvents);

  const eventTypeCounts = new Map<string, number>();
  const events: StructuredBatchEvent[] = deliveries.map(({ envelope }) => {
    eventTypeCounts.set(envelope.event.type, (eventTypeCounts.get(envelope.event.type) ?? 0) + 1);
    return {
      deliveryId: envelope.deliveryId,
      event: envelope.event,
      input: envelope.input,
    };
  });
  const structuredInput = {
    kind: 'librechat.agent_event_batch',
    version: 1,
    count: events.length,
    summary: {
      eventTypes: [...eventTypeCounts]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([type, count]) => ({ type, count })),
    },
    events,
  };
  return {
    ...parsedRoot,
    input: JSON.stringify(structuredInput),
  };
}
