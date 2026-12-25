import { logger } from '@librechat/data-schemas';
import { createHash, randomUUID } from 'node:crypto';
import { Constants, typeHolds, failedRule } from 'librechat-data-provider';
import type { EventLogDecision, EventLogSettlement } from '@librechat/data-schemas';
import type { Connection, Subscription, Watch } from 'librechat-data-provider';
import type { AgentTriggerEnqueueOptions } from '~/agents/triggers/delivery';
import type { AgentTriggerDeliveryReceipt } from '~/agents/triggers/service';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { WatchSettings, WindowSettings } from './settings';
import type { Actor, Occurrence } from './occurrence';
import type { Group, Verified } from './provider';
import type { JsonValue } from '~/agents/json';
import type { Described } from './providers';
import type { AccessCheck } from './access';
import type { EventLog } from './log';
import { createAgentTriggerEnvelope } from '~/agents/triggers/envelope';
import { AgentTriggerQueueFullError } from '~/agents/triggers/wait';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { draftOf, logKey, retentionMs } from './log';
import { claims, governs } from './controls';
import { describe } from './providers';
import { windowOf } from './settings';
import { fields } from './fields';
import { groupOf } from './group';
import { itemKey } from './item';

/**
 * Why one event did not start a run for one subscription:
 * - `off`, `event`: the subscription is turned off, or does not listen for the event.
 * - `connection`: it belongs to another connection or tenant than the delivery's.
 * - `target`: it targets something other than a new conversation, which nothing runs yet.
 * - `unfollowed`: it starts no conversation of its own (`group.only`), and none follows the
 *   event's group key under it, nor watches the item.
 * - `repository`, `branch`, `label`, `team`, `state`, `type`: a filter it sets does not hold.
 *   An event that does not name what a filter is on, such as a comment in a pull request's
 *   conversation for a branch filter, or a delivery whose sender named no type for a filter on
 *   types, does not pass it.
 * - `condition`: a condition the subscription sets (`when`) does not hold. Which rule failed is
 *   not part of the count; `failedRule` names it.
 * - `bot`: the actor is a bot and the subscription does not let bots in.
 * - `linked`: it lets in only actors linked to a LibreChat account, which nothing records yet.
 * - `actor`: the provider did not confirm the actor may write, as GitHub does not for an
 *   account that may not push to the repository.
 * - `unknown`: the provider could not be asked whether the actor may write, or has nobody to
 *   ask.
 * - `installation`: the event came through another installation than the connection's, or the
 *   connection's installation id does not read as one.
 * - `watch`: a watch on the item is no longer allowed: its subscription is gone, off, no longer
 *   allows watching, or belongs to another owner, agent or connection than the watch.
 * - `watched`: the subscription's own new conversation was not started, because a conversation
 *   watching the item under that subscription continues instead.
 * - `queue_full`: as many runs already wait to start, for the subscription or its owner, as may.
 * - `own`: the event is the deployment's own app acting, which wakes no agent.
 */
export type Skip =
  | 'off'
  | 'event'
  | 'connection'
  | 'target'
  | 'repository'
  | 'branch'
  | 'label'
  | 'type'
  | 'team'
  | 'state'
  | 'condition'
  | 'bot'
  | 'linked'
  | 'actor'
  | 'unknown'
  | 'installation'
  | 'watch'
  | 'watched'
  | 'unfollowed'
  | 'queue_full'
  | 'own';

/** One verified delivery, read into events, and the connection its installation is bound to. */
export interface Delivery {
  verified: Pick<Verified, 'digest' | 'key'>;
  occurrences: readonly Occurrence[];
  connection: Pick<Connection, 'id' | 'tenantId' | 'installation'>;
  /**
   * How long events about one item are gathered into a single turn. Absent, nothing is
   * gathered: every event starts its own turn at once.
   */
  window?: WindowSettings;
  /**
   * How long a conversation follows an item, and a group's conversation its key. Absent, a
   * subscription that groups its runs starts a new conversation for every event.
   */
  watch?: Pick<WatchSettings, 'ttlMs'>;
  /** How long the log keeps what this delivery did, in milliseconds. The default when absent. */
  keepMs?: number;
}

/**
 * What an enqueue reports back: whether it queued anything new, the queue's key for what is
 * queued, and whether it starts a conversation or continues one.
 */
interface Queued {
  fresh: boolean;
  delivery?: string;
  mode: 'start' | 'continue';
}

/** The subscription and event a decision is about; `watch` names a chat that follows it. */
interface About {
  subscription: Subscription;
  occurrence: Occurrence;
  watch?: string;
}

/**
 * The watch a subscription makes for the conversation the first event of a group starts, as
 * the router asks the store for it: `item` is the group's key. See `Watches['claim']`.
 */
export interface ClaimDraft {
  user: string;
  tenantId?: string;
  conversationId: string;
  agentId: string;
  subscription: string;
  connection: string;
  item: string;
  label: string;
  url?: string;
  origin: string;
}

export interface Routed {
  /** Events newly queued: each its own turn, or one of the events a window gathers into one. */
  enqueued: number;
  /** Runs this delivery had already queued: a redelivery, or the same body posted again. */
  duplicates: number;
  /** Event and subscription pairs that started nothing, by reason. */
  skipped: Partial<Record<Skip, number>>;
}

export interface RouteDeps {
  /** The enabled subscriptions on a connection that listen for an event type. */
  match: (
    connection: Pick<Connection, 'id' | 'tenantId'>,
    type: string,
  ) => Promise<readonly Subscription[]>;
  /** The trigger service's in-process enqueue. */
  enqueue: (
    envelope: AgentTriggerEnvelope,
    options: AgentTriggerEnqueueOptions,
  ) => Promise<AgentTriggerDeliveryReceipt>;
  /**
   * The trigger service's join-only enqueue: puts a windowed delivery into the open batch at
   * the tail of its lane, or nowhere. Absent, an event after a group's start inside its window
   * continues the conversation in a turn of its own.
   */
  join?: (
    envelope: AgentTriggerEnvelope,
    options: AgentTriggerEnqueueOptions,
  ) => Promise<{ joined: false } | { joined: true; replayed: boolean; deliveryKey: string }>;
  /**
   * The provider's answer on whether an actor may write, for subscriptions that ask for write
   * access. `null` when there is nobody to ask, as when no GitHub App is configured; such a
   * subscription then starts nothing.
   */
  access: AccessCheck | null;
  /**
   * What is known of the provider an event's item names: the events of its that no actor rule
   * applies to, those about no item, and how its installs are named. The listed providers when
   * omitted.
   */
  describe?: (
    name: string,
  ) =>
    | Pick<Described, 'title' | 'actorless' | 'itemless' | 'installs' | 'subject' | 'group'>
    | undefined;
  /**
   * The log of what each event did for each subscription. Absent, nothing is written and an
   * event is told apart from one already handled by its queue key alone.
   */
  log?: EventLog;
  /**
   * Whether an event is the deployment's own app acting. Absent, none is. A throw fails the
   * whole delivery before anything of it is queued, so it is delivered again.
   */
  own?: (installation: string, occurrence: Occurrence) => Promise<boolean>;
  /**
   * Conversations following the items an event is about. Absent, every event goes to
   * subscriptions alone.
   */
  watches?: {
    /** The watches on a connection that follow any of the items and have not ended. */
    following: (
      connection: Pick<Connection, 'id' | 'tenantId'>,
      items: readonly string[],
    ) => Promise<readonly Watch[]>;
    /** A subscription by id in any tenant, or `null`: the router checks whose it is. */
    subscription: (id: string) => Promise<Subscription | null>;
    /**
     * Claims a group key for a subscription that groups its runs: `won` when this call made the
     * claim, or else the claim already held on it. Absent, such a subscription starts a new
     * conversation for every event.
     */
    claim?: (draft: ClaimDraft, ttlMs: number) => Promise<{ won: boolean; value: Watch }>;
    /** Marks a claim's start as queued, so turns continuing it are queued behind that start. */
    publish?: (id: string) => Promise<void>;
    /** Gives up a claim whose start was never queued, so the next event claims afresh. */
    release?: (id: string) => Promise<void>;
  };
  now?: () => number;
}

export type Route = (delivery: Delivery) => Promise<Routed>;

function hash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** True when a filter is absent, or one of its entries is the value; `same` compares them. */
function holds(
  entries: readonly string[] | undefined,
  values: readonly string[],
  same: (entry: string, value: string) => boolean,
): boolean {
  if (entries == null) return true;
  return entries.some((entry) => values.some((value) => same(entry, value)));
}

const exact = (entry: string, value: string) => entry === value;
const folded = (entry: string, value: string) => entry.toLowerCase() === value.toLowerCase();
/**
 * A repository entry: `owner/name` compared without case, or `owner/*` for every repository
 * of that owner, as an organization's webhook delivers them.
 */
const repository = (entry: string, value: string) =>
  entry.endsWith('/*')
    ? value.toLowerCase().startsWith(entry.slice(0, -1).toLowerCase())
    : folded(entry, value);

/** The place among a subscription's conditions of the one an event fails, or `null` for none. */
const failed = ({ when }: Subscription, occurrence: Occurrence): number | null =>
  when == null ? null : failedRule(when, occurrence.type, fields(occurrence));

/**
 * The rules a subscription holds an event to that need nothing but the two of them: that it is
 * on, listens for the event, targets a new conversation, that each filter it sets holds, and
 * then that its conditions hold. `null` when the event passes; otherwise the first rule it fails.
 *
 * A repository filter entry is the repository's `owner/name`, compared without case as GitHub
 * compares it, `owner/*` for every repository of that owner, or its numeric id. A branch is compared exactly, as Git does. A label is
 * compared without case, as GitHub and Linear keep one label per name whatever its case. A team
 * entry is the team's key, compared without case, or its id. A state is compared exactly, by
 * the name the workspace gave it. A type is the sender's own name for the event, compared
 * exactly or by a prefix ending in `*`.
 */
export function match(subscription: Subscription, occurrence: Occurrence): Skip | null {
  if (!subscription.enabled) return 'off';
  if (!subscription.events.includes(occurrence.type)) return 'event';
  if (subscription.target !== 'new') return 'target';
  const filters = subscription.filters;
  const { repo, team } = occurrence;
  if (!holds(filters?.repositories, repo == null ? [] : [repo.name], repository)) {
    if (!holds(filters?.repositories, repo == null ? [] : [String(repo.id)], exact)) {
      return 'repository';
    }
  }
  if (!holds(filters?.branches, occurrence.branch == null ? [] : [occurrence.branch], exact)) {
    return 'branch';
  }
  if (!holds(filters?.labels, occurrence.labels ?? [], folded)) return 'label';
  if (!typeHolds(filters?.types, occurrence.kind)) return 'type';
  if (!holds(filters?.teams, team?.key == null ? [] : [team.key], folded)) {
    if (!holds(filters?.teams, team == null ? [] : [team.id], folded)) return 'team';
  }
  if (!holds(filters?.states, occurrence.state == null ? [] : [occurrence.state], exact)) {
    return 'state';
  }
  return failed(subscription, occurrence) == null ? null : 'condition';
}

/**
 * Who a provider with no rule of its own is asked about: the event's repository by name and
 * its actor's login, as GitHub is. `null` for an event that names no repository.
 */
function asked(occurrence: Occurrence, actor: Actor): { scope: string; actor: string } | null {
  return occurrence.repo == null ? null : { scope: occurrence.repo.name, actor: actor.login };
}

/**
 * The event as the run receives it: what the turn shows about it and nothing else from the
 * delivery. Every field comes from the catalog, which copied each by name and bounded it.
 */
/** What a queued event carries of its occurrence: the same for a real event and a test sample. */
export function payload(occurrence: Occurrence, key: string): { [key: string]: JsonValue } {
  const { type, item, actor, repo, label, team, occurredAt } = occurrence;
  const { title, state, url, text, sha, branch, labels, kind, bytes, thread } = occurrence;
  return {
    provider: item.provider,
    type,
    item: { ...item, key, ...(label != null && { label }) },
    ...(actor != null && { actor: { ...actor } }),
    ...(repo != null && { repo: { ...repo } }),
    ...(team != null && { team: { ...team } }),
    occurredAt,
    ...(title != null && { title }),
    ...(state != null && { state }),
    ...(url != null && { url }),
    ...(text != null && { text }),
    ...(sha != null && { sha }),
    ...(branch != null && { branch }),
    ...(labels != null && { labels: [...labels] }),
    ...(kind != null && { kind }),
    ...(bytes != null && { bytes }),
    // Where a reply goes; read by the run's host, never shown.
    ...(thread != null && { thread }),
  };
}

/**
 * The enqueue option that gathers the events sharing `parts` into one turn, or nothing for a
 * window of 0, so an ungathered event is queued exactly as it was before windows existed. The
 * window's length is part of what is shared: no batch holds events gathered for two lengths.
 */
function gathered(
  parts: readonly unknown[],
  ms: number,
): Pick<AgentTriggerEnqueueOptions, 'window'> {
  return ms > 0 ? { window: { key: hash([...parts, ms]), ms } } : {};
}

/**
 * The id of the delivery that starts a conversation with one event. Each subscription queues
 * its own delivery under it, so it names the event, not the subscription.
 */
function fireId(occurrence: Occurrence, digest: string): string {
  return `${occurrence.item.provider}_${hash([digest, occurrence.type, itemKey(occurrence.item)])}`;
}

/** The lane a conversation's event turns run in, in order, however many items it follows. */
function lane(user: string, conversationId: string): string {
  return `watch_${hash([user, conversationId])}`;
}

/**
 * The lane the start of a group's conversation runs in, apart from the lane every turn that
 * continues the conversation runs in. A lane runs its deliveries in the order they were queued,
 * so a start sharing the continuations' lane could be queued behind one routed while it was
 * still being queued, which waits for a conversation only the start can make. Apart, the start
 * runs whatever is queued for the conversation, and the continuations keep one order however
 * they reach it: through the group's claim or through a watch the agent made.
 */
export function startLane(user: string, conversationId: string): string {
  return `start_${hash([user, conversationId])}`;
}

/** Longest page address a claim stores, as the watch store bounds it. */
const URL_MAX = 2048;

/** The event's page, when it is an http(s) address the watch store keeps. */
function pageOf(occurrence: Occurrence): string | undefined {
  const { url } = occurrence;
  return url != null && url.length <= URL_MAX && /^https?:\/\//i.test(url) ? url : undefined;
}

/** True for an enqueue refused because the same delivery is already queued with other content. */
function conflicted(error: unknown): boolean {
  return error instanceof Error && error.name === 'AgentTriggerDeliveryConflictError';
}

/**
 * Turns one verified delivery into runs: for each event in it, the subscriptions on its
 * connection that listen for it and whose rules it passes each get one trigger delivery, which
 * starts a new conversation with the subscription's agent, acting as the subscription's owner
 * in the subscription's tenant.
 *
 * A conversation watching the item an event is about wins over its subscription: the event
 * continues that conversation under the watch's subscription, held to that subscription's
 * actor and bot rules, and the same subscription starts no new conversation for it. Its event
 * types and filters are not applied to a watch: the agent asked to follow the item, so every
 * catalog event about it arrives. Other subscriptions still start their own runs.
 *
 * Where a subscription's own run goes is its `group`. With none, or `by: 'event'`, every event
 * starts a conversation. Otherwise the event's group key (its item, its repository, or the
 * subscription itself) is claimed for the subscription by the first event with it, which starts
 * a conversation under an id reserved with the claim. The claim is a watch on the key, so a
 * later event with the key continues that conversation, held to the events and filters the
 * subscription listens for. Two events with a new key arriving together make one claim, so one
 * conversation: the store refuses a second, and the event that loses continues the winner's.
 * An event that names no key for the grouping starts a conversation of its own. With `only`,
 * the subscription starts none: an event no claimed or watching conversation takes is skipped.
 *
 * A delivery's identity is the digest of its signed body, or the id the provider signs where
 * it signs one, and never the provider's unsigned delivery id: GitHub's own redelivery, and
 * the same body posted again under a new id, queue nothing new. Each subscription and item gets its own delivery key, so one check suite that
 * reports on several pull requests starts one run for each, and one event several subscriptions
 * listen for starts one run for each of them.
 *
 * Nothing here caps how many runs a subscription starts: an event over the cap is routed and
 * queued like any other. The per-subscription hourly cap is applied where a run is put on
 * record, by the subscription's host, which refuses the turn as `capped` and leaves a
 * `skipped_cap` row.
 *
 * An enqueue that fails for any reason but a duplicate is thrown once every other enqueue of
 * the delivery has settled, so the caller answers with an error and the provider delivers
 * again; what was queued already is then a duplicate.
 */
export function createRoute(deps: RouteDeps): Route {
  const now = deps.now ?? Date.now;
  const known = deps.describe ?? describe;

  /** Who may start a run, for a subscription whose static rules the event passed. */
  const admits = async (
    subscription: Subscription,
    occurrence: Occurrence,
    installation: number | string,
  ): Promise<Skip | null> => {
    const provider = known(occurrence.item.provider);
    if (provider?.actorless?.includes(occurrence.type)) return null;
    const { actor } = occurrence;
    // An event that names nobody can only pass a rule that lets anyone in.
    if (actor == null) return subscription.actors === 'any' ? null : 'unknown';
    if (actor.bot) return subscription.bots ? null : 'bot';
    if (subscription.actors === 'any') return null;
    if (subscription.actors === 'linked') return 'linked';
    if (deps.access == null) return 'unknown';
    const subject = provider?.subject ? provider.subject(occurrence) : asked(occurrence, actor);
    if (subject == null) return 'unknown';
    const answer = await deps.access(installation, subject.scope, subject.actor);
    if (answer === 'write') return null;
    return answer === 'none' ? 'actor' : 'unknown';
  };

  /**
   * The delivery that starts a conversation with one event under a subscription, as `id`.
   * Every delivery a group's start gathers is built here, so they share its destination: the
   * same principal, agent, source, prompt and run.
   */
  const fire = (
    subscription: Subscription,
    occurrence: Occurrence,
    id: string,
    into?: string,
  ): AgentTriggerEnvelope =>
    createAgentTriggerEnvelope({
      mode: 'fire',
      requestId: randomUUID(),
      deliveryId: id,
      receivedAt: now(),
      principal: {
        id: subscription.user,
        ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
      },
      target: { agentId: subscription.agentId },
      event: {
        id,
        type: occurrence.type,
        occurredAt: occurrence.occurredAt,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
        payload: {
          ...payload(occurrence, itemKey(occurrence.item)),
          ...(subscription.window?.scope === 'group' && { groupWindow: true }),
        },
      },
      input: subscription.prompt,
      run: {
        metadata: { revision: subscription.revision },
        ...(into != null && { conversationId: into }),
      },
    });

  /**
   * Starts a new conversation with one event under a subscription. `into` is the id reserved
   * for that conversation by the subscription's claim on the event's group: the run then runs on
   * the start lane of that conversation, apart from the turns that continue it, which wait for
   * the conversation it makes.
   */
  const enqueue = async (
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
    into?: string,
  ): Promise<Queued> => {
    const queued = await queue(subscription, occurrence, digest, ms, into);
    return {
      fresh: queued.state === 'fresh',
      mode: 'start',
      ...(queued.state !== 'other' && { delivery: queued.delivery }),
    };
  };

  /**
   * `enqueue`, saying what became of the delivery: queued now (`fresh`), already queued as it is
   * (`again`), or already queued with other content (`other`), as one queued before the
   * subscription was edited, or for another conversation, is.
   */
  const queue = async (
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
    into?: string,
    group?: string,
  ): Promise<{ state: 'fresh' | 'again' | 'other'; delivery?: string }> => {
    const key = itemKey(occurrence.item);
    const envelope = fire(subscription, occurrence, fireId(occurrence, digest), into);
    try {
      // One lane per subscription and item: runs about one pull request start in order. A
      // group's start gathers by the group, so the events after it in the window can join it.
      const receipt = await deps.enqueue(envelope, {
        orderingKey:
          into == null
            ? `event_${hash([subscription.id, key])}`
            : startLane(subscription.user, into),
        ...gathered([group ?? key, subscription.revision], ms),
      });
      return { state: receipt.replayed ? 'again' : 'fresh', delivery: receipt.deliveryKey };
    } catch (error) {
      // The same delivery key with other content: queued before the subscription was edited.
      if (conflicted(error)) return { state: 'other' };
      throw error;
    }
  };

  /**
   * Continues a watching conversation with one event, under the watch's subscription. The turn
   * is appended below the conversation's latest reply when it runs, so the parent here is only
   * a placeholder the continuation resolver replaces. One lane per conversation keeps its
   * turns in order however many items it follows, and whether a group's claim or a watch the
   * agent made brought the event; a group's start runs on a lane apart, so none comes before it.
   */
  const continueWatch = async (
    watch: Watch,
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
    group?: string,
  ): Promise<Queued> => {
    const key = itemKey(occurrence.item);
    const id = `${occurrence.item.provider}_${hash([digest, occurrence.type, key, watch.id])}`;
    const envelope = createAgentTriggerEnvelope({
      mode: 'continue',
      requestId: randomUUID(),
      deliveryId: id,
      receivedAt: now(),
      principal: {
        id: subscription.user,
        ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
      },
      target: {
        agentId: watch.agentId,
        conversationId: watch.conversationId,
        parentMessageId: Constants.NO_PARENT as string,
      },
      event: {
        id,
        type: occurrence.type,
        occurredAt: occurrence.occurredAt,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
        payload: {
          ...payload(occurrence, key),
          watch: watch.id,
          subscriptionRevision: subscription.revision,
          ...(subscription.window?.scope === 'group' && { groupWindow: true }),
        },
      },
      input: subscription.prompt,
    });
    try {
      const receipt = await deps.enqueue(envelope, {
        orderingKey: lane(watch.user, watch.conversationId),
        ...gathered([group ?? key, subscription.revision, watch.id], ms),
      });
      return { fresh: !receipt.replayed, delivery: receipt.deliveryKey, mode: 'continue' };
    } catch (error) {
      if (conflicted(error)) return { fresh: false, mode: 'continue' };
      throw error;
    }
  };

  /**
   * Queues the start of a group's conversation under the id its claim reserved, then marks the
   * claim published: a published claim's start is queued, so the claim is kept even when the
   * same event, delivered again, finds its delivery queued with other content. A start queued
   * but not published leaves the claim pending; the same event delivered again publishes it.
   *
   * The event may have started another conversation before, under a claim since removed, as
   * when the owner stopped its watch or deleted its chat: its delivery is then queued already
   * for that conversation, nothing starts this one, and this claim is given up instead.
   */
  const start = async (
    claim: Watch,
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
  ): Promise<Queued> => {
    const queued = await queue(
      subscription,
      occurrence,
      digest,
      ms,
      claim.conversationId,
      claim.item,
    ).catch(async (error: unknown) => {
      // Nothing will start this conversation, so the next event with the key claims afresh.
      if (error instanceof AgentTriggerQueueFullError && claim.pending)
        await deps.watches?.release?.(claim.id);
      throw error;
    });
    if (queued.state === 'other') {
      if (claim.pending) await deps.watches?.release?.(claim.id);
      return { fresh: false, mode: 'start' };
    }
    if (claim.pending) await deps.watches?.publish?.(claim.id);
    return { fresh: queued.state === 'fresh', delivery: queued.delivery, mode: 'start' };
  };

  /**
   * Puts an event about a group into the batch its start is gathering, while that start has not
   * run and its window is open: the conversation then begins with every event of its first burst
   * in one turn. `null` when there is nothing to join; the event then continues the
   * conversation instead. Broader groups gather across items only when the owner opted in.
   *
   * Joining is the subscription's own route for the event, as continuing is, so the event log
   * keys both by the event and subscription alone: an event joined or continued before is not
   * routed again, whichever way it went and whatever changed since.
   */
  const join = async (
    claim: Watch,
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
  ): Promise<Queued | null> => {
    if (
      deps.join == null ||
      ms <= 0 ||
      (subscription.group?.by !== 'item' && subscription.window?.scope !== 'group')
    )
      return null;
    const key = itemKey(occurrence.item);
    const id = `${occurrence.item.provider}_${hash([digest, occurrence.type, key, 'join', claim.id])}`;
    // The store settles a key held with other content itself, by whether that row joined.
    const result = await deps.join(fire(subscription, occurrence, id, claim.conversationId), {
      orderingKey: startLane(subscription.user, claim.conversationId),
      ...gathered([claim.item, subscription.revision], ms),
    });
    if (!result.joined) return null;
    return { fresh: !result.replayed, delivery: result.deliveryKey, mode: 'start' };
  };

  /** An event about a group its claim holds: into the start's first burst, or after it. */
  const proceed = async (
    claim: Watch,
    subscription: Subscription,
    occurrence: Occurrence,
    digest: string,
    ms: number,
  ): Promise<Queued> =>
    (await join(claim, subscription, occurrence, digest, ms)) ??
    continueWatch(
      claim,
      subscription,
      occurrence,
      digest,
      ms,
      subscription.window?.scope === 'group' ? claim.item : undefined,
    );

  /** True when a watch may still continue its conversation under this subscription here. */
  const binds = (
    watch: Watch,
    subscription: Subscription | null,
    connection: Pick<Connection, 'id' | 'tenantId'>,
  ): subscription is Subscription =>
    governs(watch, subscription) &&
    watch.connection === connection.id &&
    (watch.tenantId ?? null) === (connection.tenantId ?? null);

  return async ({ verified, occurrences, connection, window, watch: follow, keepMs: keep }) => {
    const routed: Routed = { enqueued: 0, duplicates: 0, skipped: {} };
    /** Whether an event is about no item, so nothing gathers or follows it. */
    const alone = (occurrence: Occurrence) =>
      known(occurrence.item.provider)?.itemless?.includes(occurrence.type) === true;
    /** How long a subscription's events are gathered for under this delivery's settings. */
    const span = (subscription: Subscription, occurrence: Occurrence) =>
      window == null ||
      alone(occurrence) ||
      // Session prompts on opposite sides of a Stop must remain independently admissible.
      (occurrence.item.provider === 'linear' && occurrence.item.kind === 'session')
        ? 0
        : windowOf(subscription, window);
    /** What tells this delivery from another: the id its provider signed, or its body's digest. */
    const identity = verified.key ?? verified.digest;
    const at = now();
    const keepMs = keep ?? retentionMs(undefined);
    /** Every decision of this delivery, written to the log at once. */
    const decisions: EventLogDecision[] = [];
    /** The events cleared to be queued, each with the entry that claims it. */
    const planned: Array<{ key: string; run: () => Promise<Queued> }> = [];
    /**
     * The log's key for a decision, and the pair it shares with every chat the event reaches.
     * The subscription's own route, whether it starts a chat or continues the one its group
     * started, is keyed by the pair itself; a chat following the item by a watch, by its watch.
     */
    const named = (about: About) => {
      const pair = logKey(identity, about.occurrence, about.subscription.id);
      const key =
        about.watch == null
          ? pair
          : logKey(identity, about.occurrence, about.subscription.id, about.watch);
      return { key, pair };
    };
    /**
     * Counts a skip, and logs it against the subscription it turned the event away from. A
     * caller that names none, such as an event the deployment's own app caused, only counts.
     */
    const skip = (reason: Skip, about?: About, rule?: number) => {
      routed.skipped[reason] = (routed.skipped[reason] ?? 0) + 1;
      if (deps.log == null || about == null) return;
      const { key, pair } = named(about);
      decisions.push({
        ...draftOf(key, pair, about.subscription, about.occurrence, at, keepMs),
        outcome: 'skipped',
        reason,
        ...(rule != null && { rule }),
      });
    };
    /** Holds an event cleared for a subscription until the whole delivery is decided. */
    const plan = (about: About, run: () => Promise<Queued>) => {
      const { key, pair } = named(about);
      if (deps.log != null) {
        decisions.push({
          ...draftOf(key, pair, about.subscription, about.occurrence, at, keepMs),
          outcome: 'pending',
          mode: about.watch == null ? 'start' : 'continue',
        });
      }
      planned.push({ key, run });
    };
    /**
     * The install an event may be acted on through, or `null` when it is not the connection's.
     * A provider with installs names each event's, and the connection's stored id must read as
     * one; a provider without them has only the connection.
     */
    const through = (occurrence: Occurrence): number | string | null => {
      const installs = known(occurrence.item.provider)?.installs;
      if (installs == null) return connection.installation;
      const installation = installs.read(connection.installation);
      if (installation == null) return null;
      return occurrence.installation == null || occurrence.installation === installation
        ? installation
        : null;
    };
    const types = Array.from(new Set(occurrences.map((occurrence) => occurrence.type)));
    const listening = new Map(
      await Promise.all(
        types.map(async (type) => [type, await deps.match(connection, type)] as const),
      ),
    );

    /** The key a subscription groups an event's run under, or `null` for a run of its own. */
    const groupFor = (subscription: Subscription, occurrence: Occurrence): Group | null => {
      const by = subscription.group?.by ?? 'event';
      return by === 'event' ? null : groupOf(occurrence, by, known(occurrence.item.provider));
    };
    // The items the events are about, which a conversation may follow from a chat, and the keys
    // the subscriptions listening for them group by, which their own conversations follow. An
    // event about no item, under a subscription that groups nothing, reads no watch.
    const keys = new Set<string>();
    for (const occurrence of occurrences) {
      if (!alone(occurrence)) keys.add(itemKey(occurrence.item));
      for (const subscription of listening.get(occurrence.type) ?? []) {
        const grouped = groupFor(subscription, occurrence);
        if (grouped != null) keys.add(grouped.key);
      }
    }
    const watching =
      deps.watches == null || keys.size === 0
        ? []
        : await deps.watches.following(connection, Array.from(keys));
    /**
     * Each watch's subscription, read once per delivery however many events name its item, and
     * the watches it still lets continue. Only those win over their subscription's own run: a
     * watch its subscription no longer allows must not silence that subscription too.
     */
    const governing = new Map(
      await Promise.all(
        Array.from(new Set(watching.map((watch) => watch.subscription))).map(
          async (id) => [id, (await deps.watches?.subscription(id)) ?? null] as const,
        ),
      ),
    );
    const eligible = new Map<Watch, Subscription>();
    /** The conversations subscriptions started for a group, by subscription and key. */
    const claimed = new Map<string, Watch>();
    for (const watch of watching) {
      const subscription = governing.get(watch.subscription) ?? null;
      if (!binds(watch, subscription, connection)) continue;
      eligible.set(watch, subscription);
      if (claims(watch, subscription)) claimed.set(hash([watch.subscription, watch.item]), watch);
    }
    const owned = new Set(claimed.values());

    const tasks: Promise<void>[] = [];
    for (const occurrence of occurrences) {
      const installation = through(occurrence);
      if (installation != null && (await deps.own?.(String(installation), occurrence))) {
        skip('own');
        continue;
      }
      const key = itemKey(occurrence.item);
      /** The subscriptions whose watches on this item continue a conversation instead. */
      const watched = new Set<string>();
      for (const watch of watching) {
        // A conversation a subscription started for a group is that subscription's own run,
        // routed with it below while it groups; here are the conversations that follow the item
        // as any chat does, including one whose subscription has stopped grouping.
        if (watch.item !== key || owned.has(watch)) continue;
        if (installation == null) {
          skip('installation');
          continue;
        }
        const subscription = eligible.get(watch);
        if (subscription == null) {
          skip('watch');
          continue;
        }
        const about: About = { subscription, occurrence, watch: watch.id };
        // An event the chat did not ask for is left to the subscription's own route.
        if (watch.events != null && !watch.events.includes(occurrence.type)) {
          skip('event', about);
          continue;
        }
        watched.add(subscription.id);
        // The conditions hold for every run under the subscription, so for a chat's too.
        const rule = failed(subscription, occurrence);
        if (rule != null) {
          skip('condition', about, rule);
          continue;
        }
        tasks.push(
          (async () => {
            const refused = await admits(subscription, occurrence, installation);
            if (refused != null) {
              skip(refused, about);
              return;
            }
            plan(about, () =>
              continueWatch(
                watch,
                subscription,
                occurrence,
                identity,
                span(subscription, occurrence),
              ),
            );
          })(),
        );
      }
      for (const subscription of listening.get(occurrence.type) ?? []) {
        if (watched.has(subscription.id)) {
          skip('watched');
          continue;
        }
        if (
          subscription.connection !== connection.id ||
          (subscription.tenantId ?? null) !== (connection.tenantId ?? null)
        ) {
          skip('connection');
          continue;
        }
        const about: About = { subscription, occurrence };
        if (installation == null) {
          skip('installation', about);
          continue;
        }
        const missed = match(subscription, occurrence);
        if (missed != null) {
          // A condition that failed is named by its place among the subscription's rules.
          const rule = missed === 'condition' ? failed(subscription, occurrence) : null;
          skip(missed, about, rule ?? undefined);
          continue;
        }
        const grouped = groupFor(subscription, occurrence);
        // The conversation the subscription started for the event's group, which it continues.
        const held =
          grouped == null ? undefined : claimed.get(hash([subscription.id, grouped.key]));
        // One that starts none of its own has nowhere to go without one, or a watching chat.
        if (held == null && subscription.group?.only === true) {
          skip('unfollowed', about);
          continue;
        }
        const claims = deps.watches?.claim;
        const ttlMs = follow?.ttlMs;
        // Each enqueue is settled where it starts: one that fails while another subscription is
        // still waiting on GitHub is recorded, never left as a rejection nothing handles yet.
        tasks.push(
          (async () => {
            const refused = await admits(subscription, occurrence, installation);
            if (refused != null) {
              skip(refused, about);
              return;
            }
            const ms = span(subscription, occurrence);
            const origin = fireId(occurrence, identity);
            if (held != null) {
              // The event that started the conversation, delivered again, is the same start.
              plan(about, () =>
                held.origin === origin
                  ? start(held, subscription, occurrence, identity, ms)
                  : proceed(held, subscription, occurrence, identity, ms),
              );
              return;
            }
            // An event of no group has a conversation of its own, and so has every event while
            // there is no store to hold a group's claim in.
            if (grouped == null || claims == null || ttlMs == null) {
              plan(about, () => enqueue(subscription, occurrence, identity, ms));
              return;
            }
            plan(about, async () => {
              const page = subscription.group?.by === 'item' ? pageOf(occurrence) : undefined;
              const claim = await claims(
                {
                  user: subscription.user,
                  ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
                  conversationId: randomUUID(),
                  agentId: subscription.agentId,
                  subscription: subscription.id,
                  connection: connection.id,
                  item: grouped.key,
                  label: grouped.label,
                  ...(page != null && { url: page }),
                  origin,
                },
                ttlMs,
              );
              const first = claim.value;
              // This event made the claim, or is the one that did, delivered again: it starts
              // the conversation. Any other continues the one the claim started.
              return claim.won || first.origin === origin
                ? start(first, subscription, occurrence, identity, ms)
                : proceed(first, subscription, occurrence, identity, ms);
            });
          })(),
        );
      }
    }
    // Every task is awaited, so none settles unobserved; an admission that throws is a defect.
    const settled = await Promise.allSettled(tasks);
    const defect = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (defect != null) throw defect.reason;

    // One write decides the whole delivery. An event already queued for a subscription, however
    // it was routed then, is not queued again.
    const handled = deps.log != null ? await deps.log.decide(decisions) : new Set<string>();
    /** The first enqueue that failed, held in a box so a rejection with no reason still counts. */
    let failure: { error: unknown } | undefined;
    const settlements: EventLogSettlement[] = [];
    await Promise.all(
      planned.map(async ({ key, run }) => {
        if (handled.has(key)) {
          routed.duplicates += 1;
          return;
        }
        try {
          const queued = await run();
          if (queued.fresh) routed.enqueued += 1;
          else routed.duplicates += 1;
          // A replay names the run queued before, by this delivery or one racing it: the
          // entry is that run's, not a duplicate of it.
          settlements.push(
            queued.delivery != null
              ? { key, outcome: 'queued', delivery: queued.delivery, mode: queued.mode }
              : { key, outcome: 'duplicate' },
          );
        } catch (error) {
          if (error instanceof AgentTriggerQueueFullError) {
            routed.skipped.queue_full = (routed.skipped.queue_full ?? 0) + 1;
            settlements.push({ key, outcome: 'skipped', reason: 'queue_full' });
            return;
          }
          failure ??= { error };
          settlements.push({ key, outcome: 'failed', reason: 'unavailable' });
        }
      }),
    );
    if (deps.log != null && settlements.length > 0) {
      // What was queued is queued whatever the log does next: a lost write leaves the entry
      // pending, which a delivery of the same event claims again.
      await deps.log
        .settle(settlements)
        .catch((error: unknown) =>
          logger.warn('[events] event log could not be settled', getSafeErrorMetadata(error)),
        );
    }
    if (failure != null) throw failure.error;
    return routed;
  };
}
