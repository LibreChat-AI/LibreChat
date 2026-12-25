import type { AgentEventProvider, AgentEventType } from 'librechat-data-provider';
import type { Entry, Limits, Outcome } from './occurrence';
import { describe, entries } from './providers';
import { LIMITS } from './occurrence';

export * from './occurrence';

/** The fixed list of events an agent can be subscribed to, by stored id. */
export const catalog: Readonly<Record<AgentEventType, Entry>> = entries;

/**
 * Reads one verified delivery: the provider's name for the event and its parsed JSON body, as
 * that provider reads it. An event of a provider nobody lists is `ignored`. `limits` defaults
 * to `LIMITS`.
 *
 * It never throws for what a JSON payload contains and never returns payload text in an error,
 * so a failure is safe to log. The caller must have verified the delivery's signature first:
 * nothing here can tell a forged payload from a real one.
 */
export function normalize(
  provider: AgentEventProvider,
  event: string,
  body: unknown,
  limits: Limits = LIMITS,
): Outcome {
  const found = describe(provider);
  if (found == null) {
    return { ok: false, error: { code: 'ignored', reason: 'event' } };
  }
  return found.read(event, body, limits);
}
