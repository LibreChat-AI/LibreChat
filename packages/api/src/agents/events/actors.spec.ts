import { subscriptionActors } from 'librechat-data-provider';
import type { Subscription } from 'librechat-data-provider';
import type { RouteDeps } from './route';
import { INSTALLATION_ID, reviewSubmitted } from './fixtures.helper';
import { ACTOR_RULES } from './controls';
import { createRoute } from './route';
import { normalize } from './catalog';

const REVIEW = 'github.pull_request_review.submitted';
const connection = { id: 'conn_1', tenantId: undefined, installation: String(INSTALLATION_ID) };

const subscription = (actors: Subscription['actors']): Subscription => ({
  id: `sub_${actors}`,
  user: 'user-1',
  connection: connection.id,
  agentId: 'agent_root',
  events: [REVIEW],
  target: 'new',
  prompt: 'Read the event and act on it.',
  actors,
  bots: false,
  enabled: true,
  watch: false,
  revision: 1,
});

/** One review by a person, routed to one subscription that holds its actors to `rule`. */
async function routed(rule: Subscription['actors']) {
  const read = normalize('github', 'pull_request_review', reviewSubmitted());
  if (!read.ok) throw new Error('fixture did not read');
  const enqueue = jest.fn<ReturnType<RouteDeps['enqueue']>, Parameters<RouteDeps['enqueue']>>(
    async () => ({
      id: 'delivery_1',
      deliveryKey: 'trigger_1',
      status: 'pending',
      availableAt: new Date(0),
      replayed: false,
    }),
  );
  const route = createRoute({
    match: async () => [subscription(rule)],
    enqueue,
    // GitHub confirms the actor may push, so only the rule itself can keep the event out.
    access: async () => 'write',
    now: () => 1_000,
  });
  return route({ verified: { digest: 'a'.repeat(64) }, occurrences: read.value, connection });
}

describe('the actor rules an owner is told are decided', () => {
  it('names only rules a subscription may store', () => {
    expect(ACTOR_RULES.length).toBeGreaterThan(0);
    for (const rule of ACTOR_RULES) expect(subscriptionActors).toContain(rule);
  });

  it.each(subscriptionActors)(
    'are the rules the router starts a run under, and no other: %s',
    async (rule) => {
      const outcome = await routed(rule);
      if (ACTOR_RULES.includes(rule)) {
        // A rule the owner is told is decided lets a confirmed actor's event through.
        expect(outcome).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
        return;
      }
      // A rule left out of the list starts nothing, whoever the actor is.
      expect(outcome.enqueued).toBe(0);
      expect(Object.values(outcome.skipped)).toEqual([1]);
    },
  );
});
