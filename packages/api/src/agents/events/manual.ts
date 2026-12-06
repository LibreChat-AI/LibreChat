import { randomUUID } from 'node:crypto';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import { MANUAL_SUBSCRIPTION_EVENT, SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { createAgentTriggerEnvelope } from '~/agents/triggers/envelope';

export function manualIdentity(subscription: Subscription): SubscriptionIdentity {
  return {
    subscriptionId: subscription.id,
    ownerId: subscription.user,
    tenantId: subscription.tenantId ?? null,
    agentId: subscription.agentId,
    invocationMode: 'delegated',
  };
}

export function manualEnvelope(subscription: Subscription): AgentTriggerEnvelope {
  const id = randomUUID();
  const now = Date.now();
  return createAgentTriggerEnvelope({
    mode: 'fire',
    requestId: id,
    deliveryId: id,
    receivedAt: now,
    principal: { id: subscription.user, tenantId: subscription.tenantId },
    target: { agentId: subscription.agentId },
    event: {
      id,
      type: MANUAL_SUBSCRIPTION_EVENT,
      occurredAt: now,
      source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
    },
    input: subscription.prompt,
    run: { metadata: { revision: subscription.revision } },
  });
}

export function manualRevision(metadata: unknown): number | undefined {
  if (metadata == null || typeof metadata !== 'object' || !('revision' in metadata)) return;
  const { revision } = metadata;
  if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) {
    return revision;
  }
}
