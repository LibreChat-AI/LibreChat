import type { SubscriptionActors, Subscription, WatchPause, Watch } from 'librechat-data-provider';

/**
 * The rules for who may start a run that an event can be held to today. `linked`, accounts
 * linked to a user here, is a rule a subscription may store, but nothing records such links
 * yet, so the router skips every event under it. An owner is told which rules are decided
 * with their subscriptions, so the rule is not offered as if it started runs.
 */
export const ACTOR_RULES: readonly SubscriptionActors[] = ['write', 'any'];

/** The tool that has the conversation follow a pull request. */
export const WATCH_TOOL = 'watch';
/** The tool that stops following one. */
export const UNWATCH_TOOL = 'unwatch';

/**
 * Host controls, not grantable tools: they are offered only when the owner let the agent's
 * subscription watch, act only on this conversation's own watches, and are bounded by the
 * per-conversation limit. A run's grant does not list them and does not refuse them.
 */
export const WATCH_TOOLS: readonly string[] = [WATCH_TOOL, UNWATCH_TOOL];

/**
 * Why the subscription does not let the watch continue its conversation now, or `undefined`
 * when it does: it must be the same one, for the same owner, agent, connection and tenant
 * (`unbound` otherwise), on (`subscription_off`), and still allow watching (`watching_off`).
 *
 * A watch the subscription made for the conversation the first event of a group started (one
 * with an `origin`) is allowed by the subscription's grouping as well: while it still groups
 * its runs into conversations, whatever it lets the agent follow from a chat. Once it no longer
 * groups, the watch is an ordinary one, held to the ordinary rule.
 */
export function pauseOf(
  watch: Watch,
  subscription: Subscription | null | undefined,
): WatchPause | undefined {
  if (
    subscription == null ||
    subscription.id !== watch.subscription ||
    subscription.user !== watch.user ||
    subscription.agentId !== watch.agentId ||
    subscription.connection !== watch.connection ||
    (subscription.tenantId ?? null) !== (watch.tenantId ?? null)
  )
    return 'unbound';
  if (!subscription.enabled) return 'subscription_off';
  if (claims(watch, subscription)) return undefined;
  if (!subscription.watch) return 'watching_off';
  return undefined;
}

/**
 * True when a watch is its subscription's claim on a group's key: made by the subscription's
 * first event of the group, while the subscription still groups its runs. Such a watch is
 * routed as the subscription's own run, and takes only what the subscription listens for.
 */
export function claims(watch: Watch, subscription: Subscription | null | undefined): boolean {
  return watch.origin != null && (subscription?.group?.by ?? 'event') !== 'event';
}

/**
 * True when the subscription still lets the watch continue its conversation. Read where an
 * event is routed, again when its turn is dispatched, and where the owner lists the watch.
 */
export function governs(
  watch: Watch,
  subscription: Subscription | null | undefined,
): subscription is Subscription {
  return pauseOf(watch, subscription) === undefined;
}

/** A pre-upgrade continuation can only be attributed safely to an unedited subscription. */
export function matchesWatchRevision(payload: unknown, revision: number): boolean {
  const routed =
    payload != null && typeof payload === 'object' && 'subscriptionRevision' in payload
      ? payload.subscriptionRevision
      : undefined;
  return routed === undefined ? revision === 0 : routed === revision;
}
