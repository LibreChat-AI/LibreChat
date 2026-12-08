import { createHash, randomUUID } from 'node:crypto';
import type { AllMethods, AppConfig, EventLogs, Subscriptions } from '@librechat/data-schemas';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import {
  createAgentTriggerEnvelope,
  getAgentTriggerIdempotencyKey,
} from '~/agents/triggers/envelope';
import { MANUAL_SUBSCRIPTION_EVENT, SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { retentionMs } from './log';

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

/** Records only trusted, capability-fenced manual deliveries. Retries retain the original time. */
export function createManualActivity(deps: {
  getSubscription: Subscriptions['get'];
  getAppConfig: (options: { baseOnly: true }) => Promise<AppConfig | undefined>;
  record: EventLogs['recordManual'];
}): (envelope: AgentTriggerEnvelope) => Promise<void> {
  return async (envelope) => {
    const { event, principal, target, receivedAt } = envelope;
    if (
      envelope.mode !== 'fire' ||
      event.source.type !== SUBSCRIPTION_SOURCE ||
      event.type !== MANUAL_SUBSCRIPTION_EVENT
    )
      return;
    const [subscription, config] = await Promise.all([
      deps.getSubscription(event.source.id, principal.userId),
      deps.getAppConfig({ baseOnly: true }),
    ]);
    if (
      !subscription ||
      subscription.user !== principal.userId ||
      (subscription.tenantId ?? null) !== (principal.tenantId ?? null) ||
      subscription.agentId !== target.agentId
    )
      return;
    const delivery = getAgentTriggerIdempotencyKey(envelope);
    const key = manualLogKey(delivery);
    const keep = retentionMs(config?.endpoints?.agents?.events?.log?.retentionDays);
    if (receivedAt + keep <= Date.now()) return;
    await deps.record(
      {
        key,
        pair: key,
        user: subscription.user,
        tenantId: subscription.tenantId,
        subscription: subscription.id,
        agentId: subscription.agentId,
        connection: subscription.connection,
        type: MANUAL_SUBSCRIPTION_EVENT,
        at: new Date(receivedAt),
        expiresAt: new Date(receivedAt + keep),
      },
      delivery,
    );
  };
}

function manualLogKey(delivery: string): string {
  return `evl_${createHash('sha256').update(delivery).digest('base64url')}`;
}

export function createManualCapSettlement(deps: {
  delivery: AllMethods['settleManualSubscriptionCap'];
  log: EventLogs['settle'];
}): AllMethods['settleManualSubscriptionCap'] {
  return async (scope) => {
    const { deliveryKey: delivery } = scope;
    const [done] = await Promise.all([
      deps.delivery(scope),
      deps.log([{ key: manualLogKey(delivery), outcome: 'skipped', delivery }]),
    ]);
    return done;
  };
}
