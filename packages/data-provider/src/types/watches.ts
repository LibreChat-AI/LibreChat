import type { ToolNeeds } from './subscriptions';

/**
 * A conversation following one pull request: the provider's events about it continue that
 * conversation instead of starting new ones, under the subscription that allowed it.
 */
export interface Watch {
  id: string;
  /** The user whose conversation it continues. */
  user: string;
  tenantId?: string;
  conversationId: string;
  agentId: string;
  /** The subscription whose grant and rules its turns run under. */
  subscription: string;
  /** The connection whose deliveries it follows. */
  connection: string;
  /** The followed item's key, such as `github:pr:<repository id>#<number>`. */
  item: string;
  /** How the item reads to people, such as `owner/repo#123`; the key holds no name. */
  label: string;
  /** The pull request's page, when it is an http(s) address. */
  url?: string;
  /**
   * Present on the watch a subscription made for the conversation the first event of a group
   * started, under its `group`: that delivery's id. `item` is then the group's key, such as a
   * pull request's or a repository's. A subscription holds one such watch per key, so a later
   * event with the key continues this conversation instead of starting another, and the same
   * delivery sent again is still known as the one that started it.
   */
  origin?: string;
  /**
   * True on such a watch until the delivery that starts its conversation is queued. A turn that
   * continues the conversation meanwhile is queued apart from it, so it cannot hold that start
   * back.
   */
  pending?: boolean;
  /**
   * Set when the `subscribe` tool made it. The person's own access to the item at the provider
   * is then asked about again before each event reaches the chat.
   */
  madeBy?: 'agent';
  /** What the agent is to do with the item's events, in place of the subscription's own. */
  instructions?: string;
  /** The only event types that reach the chat. Absent: every type about the item. */
  events?: string[];
  /** `false`: its turns use no tools, whatever the trigger allows. */
  tools?: boolean;
  /** Events by bots reach the chat too, whether or not the trigger lets bots in. */
  bots?: boolean;
  /** The tools its agent asked for that the person has not turned down. */
  needs?: ToolNeeds;
  /** Why the latest event did not reach the chat, until one does again. */
  held?: WatchHold;
  /** When it was made, as an ISO date. */
  createdAt: string;
  /** When it ends on its own, as an ISO date. */
  expiresAt: string;
}

/**
 * Why a person's own access to a followed item was not confirmed: their account may no longer
 * see it (`access_lost`), it is not connected here (`account_unlinked`), or people cannot
 * connect one on this deployment any more (`account_unset`).
 */
export const watchHolds = ['access_lost', 'account_unlinked', 'account_unset'] as const;
export type WatchHold = (typeof watchHolds)[number];

/**
 * Why a stored watch continues nothing for now: its subscription is off, no longer allows
 * watching, or no longer governs it (another agent, connection or owner, or gone); or the
 * person's own access to the item was not confirmed for its latest event.
 */
export type WatchPause = 'subscription_off' | 'watching_off' | 'unbound' | WatchHold;

/** A watch as its owner lists it: `paused` is absent while events still continue it. */
export interface ListedWatch extends Watch {
  paused?: WatchPause;
}

export interface WatchesResponse {
  watches: ListedWatch[];
}

/** Stable codes a watch route answers a failure with. */
export const watchErrorCodes = ['watch_invalid', 'watch_not_found', 'watch_unavailable'] as const;
export type WatchErrorCode = (typeof watchErrorCodes)[number];
