import type { RecordedRunRef } from '@librechat/data-schemas';
import type { ExecutionContext } from '~/agents/authority/context';
import type { EventRow } from '~/agents/host/context';

/** A subscription's run, found by its delivery's key. */
export type RunRef = RecordedRunRef & { readonly delivery: { readonly key: string } };

/**
 * The run's own record: the subscription and the delivery that started it. Nothing for a turn
 * that reports earlier work, whose run is the one that began it and is recorded there, or for
 * a context that names no subscription or no delivery key.
 */
export function recordOf(executionContext?: ExecutionContext): RunRef | undefined {
  const source = executionContext?.source;
  if (source?.type !== 'trigger' || source.subject?.kind !== 'subscription' || source.origin)
    return;
  const key = source.delivery?.key;
  if (!key) return;
  return {
    subject: { kind: 'subscription', id: source.subject.id },
    delivery: { key, event: { occurredAt: source.delivery.event.occurredAt } },
  };
}

/** The same as plain JSON, as the processes name it to each other. */
export const toRow = ({ subject, delivery }: RunRef): EventRow => ({
  subscription: subject.id,
  key: delivery.key,
  occurredAt: delivery.event.occurredAt,
});

export const fromRow = ({ subscription, key, occurredAt }: EventRow): RunRef => ({
  subject: { kind: 'subscription', id: subscription },
  delivery: { key, event: { occurredAt } },
});
