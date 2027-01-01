import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import { tool } from '@librechat/agents/langchain/tools';
import type {
  AgentTriggerDeliveryMethods,
  AgentTriggerLaneTail,
  Watches,
  Subscriptions,
  Connections,
  IUser,
  EventStops,
  TriggerRuns,
} from '@librechat/data-schemas';
import type {
  Connection,
  ListedWatch,
  Subscription,
  Watch,
  WatchErrorCode,
  WatchHold,
} from 'librechat-data-provider';
import type { GenericTool } from '@librechat/agents';
import type { Response } from 'express';
import type {
  AgentTriggerContinuePreparation,
  AgentTriggerExecutionHostDeps,
} from '~/agents/triggers/host';
import type { ContinueGenerationState } from '~/agents/triggers/bindingResolver';
import type { AgentContinueTriggerEnvelope } from '~/agents/triggers/envelope';
import type { Located, LocateDeps, LocateQuestion } from './locate';
import type { SubscriptionHost } from './subject';
import type { WatchSettings } from './settings';
import type { People, Unseen } from './person';
import type { EventConfig } from './settings';
import type { Providers } from './providers';
import type { ServerRequest } from '~/types';
import {
  claims,
  governs,
  pauseOf,
  matchesWatchRevision,
  WATCH_TOOL,
  UNWATCH_TOOL,
} from './controls';
import {
  getAgentTriggerIdempotencyKey,
  parseAgentTriggerEnvelope,
} from '~/agents/triggers/envelope';
import { START_EXPIRED, STARTS_GIVEN_UP } from '~/agents/triggers/wait';
import { AgentTriggerExecutionError } from '~/agents/triggers/host';
import { generationBusy } from '~/agents/triggers/bindingResolver';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { eventSettings, watchSettings } from './settings';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getRunSecrets } from '~/agents/host/context';
import { laneKey } from '~/agents/triggers/delivery';
import { locateItem, readItem } from './locate';
import { describe } from './providers';
import { startLane } from './route';
import { eventItem } from './item';

export { governs, pauseOf, WATCH_TOOL, UNWATCH_TOOL, WATCH_TOOLS } from './controls';

/** True for a subscription under which this agent may follow pull requests from a chat. */
export function allowsWatching(subscription: Subscription, agentId: string): boolean {
  return subscription.enabled && subscription.watch && subscription.agentId === agentId;
}

/**
 * Why a `watch` call followed nothing:
 * - `invalid`: the pull request could not be read from what was given.
 * - `not_accessible`: no active connection under a subscription that allows watching holds the
 *   repository, so none would receive its events.
 * - `limit`: the conversation already follows as many pull requests as it may.
 * - `unavailable`: the provider could not be asked; trying again later may work.
 */
export type WatchRefusal = 'invalid' | 'not_accessible' | 'limit' | 'unavailable';

export interface WatchToolDeps extends LocateDeps {
  owner: { id: string; tenantId?: string };
  agentId: string;
  conversationId: string;
  /** Asks the process that can reach the providers, where this one was handed the run. */
  find?: (question: LocateQuestion) => Promise<Located>;
  watches: Pick<Watches, 'add' | 'list' | 'remove'>;
  settings: () => Promise<WatchSettings>;
}

type Answer =
  | { status: 'watching'; pullRequest: string; url?: string; until: string; renewed: boolean }
  | { status: 'stopped'; pullRequest: string }
  | { status: 'refused'; reason: WatchRefusal | 'not_watching' };

const answer = (value: Answer): string => JSON.stringify(value);

/**
 * Follows a pull request from this conversation: finds the first subscription allowing it whose
 * connection's installation holds the repository, and stores a watch under it. The watch
 * holds the repository's numeric id, so a rename does not lose it.
 */
export async function watchPullRequest(deps: WatchToolDeps, input: string): Promise<Answer> {
  const located = await (deps.find?.({ item: input, agentId: deps.agentId }) ??
    locateItem(deps, input));
  if (!located.ok) return { status: 'refused', reason: located.reason };
  if (located.through == null) return { status: 'refused', reason: 'not_accessible' };
  const settings = await deps.settings();
  const added = await deps.watches.add(
    deps.owner.id,
    {
      conversationId: deps.conversationId,
      agentId: deps.agentId,
      ...located.through,
    },
    { max: settings.max, ttlMs: settings.ttlMs },
  );
  if (!added.ok) return { status: 'refused', reason: 'limit' };
  return {
    status: 'watching',
    pullRequest: added.value.label,
    ...(added.value.url != null && { url: added.value.url }),
    until: added.value.expiresAt,
    renewed: !added.created,
  };
}

/** Stops following a pull request this conversation follows, found by its `owner/name#123`. */
export async function unwatchPullRequest(deps: WatchToolDeps, input: string): Promise<Answer> {
  const located = await (deps.find?.({ item: input }) ?? readItem(deps, input));
  if (!located.ok) return { status: 'refused', reason: located.reason };
  const wanted = located.reference.toLowerCase();
  const held = await deps.watches.list(deps.owner.id, deps.conversationId);
  const watch = held.find((entry) => entry.label.toLowerCase() === wanted);
  if (watch == null || !(await deps.watches.remove(watch.id, deps.owner.id))) {
    return { status: 'refused', reason: 'not_watching' };
  }
  return { status: 'stopped', pullRequest: watch.label };
}

const reference = z
  .string()
  .min(3)
  .max(500)
  .describe('The pull request, as its page URL or as owner/name#number.');

/**
 * The `watch` and `unwatch` tools, for a run in a conversation whose agent has at least one
 * subscription of its owner that allows watching. `undefined` when there is none.
 */
export function createWatchTools(deps: WatchToolDeps): GenericTool[] | undefined {
  if (deps.subscriptions.length === 0) return;
  const watch = tool(async ({ pullRequest }) => answer(await watchPullRequest(deps, pullRequest)), {
    name: WATCH_TOOL,
    description:
      'Follow a GitHub pull request from this conversation. When a review is submitted, a ' +
      'review or conversation comment is posted, its checks finish, or it is closed, the ' +
      'event arrives here as a new turn, so there is no need to check on it. Use this after ' +
      'opening or updating a pull request whose outcome you need. A watch ends on its own ' +
      'after a while; calling this again on the same pull request renews it.',
    schema: z.object({ pullRequest: reference }).strict(),
  });
  const unwatch = tool(
    async ({ pullRequest }) => answer(await unwatchPullRequest(deps, pullRequest)),
    {
      name: UNWATCH_TOOL,
      description:
        'Stop following a GitHub pull request this conversation follows, for example once ' +
        'nothing more is expected of it.',
      schema: z.object({ pullRequest: reference }).strict(),
    },
  );
  return [watch, unwatch];
}

type ContinueResolver = NonNullable<AgentTriggerExecutionHostDeps['prepareContinue']>;

/**
 * How long a group's conversation may hold no reply before its claim is given up. The turn that
 * starts it runs on a lane of its own, apart from the turns that continue it, so a continuation
 * can find no reply and no running turn before that turn has run, or once it ended without one,
 * as a refused or failed run does. The wait covers that turn's own retries; after it the claim
 * is released, so the next event of the group starts a conversation again. A bound on recovery
 * from a run that never started, not a setting an operator tunes.
 */
export const CLAIM_PENDING_MS: number = 10 * 60 * 1000;

export interface WatchContinueResolverDeps {
  watches: Pick<Watches, 'get' | 'remove'> & Partial<Pick<Watches, 'hold'>>;
  /** The governing subscription as it stands, read again for every turn. */
  subscriptions: Pick<Subscriptions, 'get'>;
  /**
   * The person's own access to a followed item, asked about before each turn of a watch the
   * `subscribe` tool made. Absent, no event of such a watch reaches its conversation.
   */
  people?: Pick<People, 'allowed'>;
  getMessages: (
    filter: { user: string; conversationId: string; isCreatedByUser: boolean },
    select: string,
    options: { sort: Record<string, 1 | -1>; limit: number },
  ) => Promise<Array<{ messageId: string }>>;
  getGenerationJob?: (
    conversationId: string,
  ) => Promise<ContinueGenerationState | null | undefined>;
  recovery?: {
    runs: Pick<TriggerRuns, 'get'>;
    getDelivery: AgentTriggerDeliveryMethods['getAgentTriggerDelivery'];
    stops: Pick<EventStops, 'covers' | 'cutoff'>;
    getConvo: (user: string, id: string, options: { omitMessages: true }) => Promise<object | null>;
    getEpoch: (id: string) => Promise<number>;
  };
  /** The delivery queued last in a lane: where the start of a group's conversation stands. */
  getLast?: AgentTriggerDeliveryMethods['getLastAgentTriggerLaneDelivery'];
  /** Puts an event that gets no turn on record, so its owner reads why. */
  giveUp: SubscriptionHost['giveUp'];
  now?: () => number;
}

/** The code each hold's event is put on record under. */
const HELD_CODES: Record<WatchHold, string> = {
  access_lost: 'WATCH_ACCESS_LOST',
  account_unlinked: 'WATCH_ACCOUNT_UNLINKED',
  account_unset: 'WATCH_ACCOUNT_UNSET',
};

/**
 * Ends a continuation that gets no turn. The row is written first: an event settled without
 * one would be listed as waiting for good, so a row that cannot be written is retried.
 */
async function passOver(
  deps: WatchContinueResolverDeps,
  envelope: AgentContinueTriggerEnvelope,
  code: string,
): Promise<AgentTriggerContinuePreparation> {
  try {
    await deps.giveUp(envelope, { code, status: 403 });
  } catch (error) {
    logger.warn(
      '[events] An event with no turn was not put on record',
      getSafeErrorMetadata(error),
    );
    throw refused('Run state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
  }
  return { status: 'settled' };
}

/** A turn that would continue a conversation whose start was given up is given up with it. */
function startExpired(): AgentTriggerExecutionError {
  return new AgentTriggerExecutionError('The conversation was not started in time.', {
    mode: 'continue',
    certainty: 'definite',
    retryable: false,
    code: START_EXPIRED,
    status: 404,
  });
}

/** How often a turn looks again whether the start it comes after got its place. */
const START_PARKED_RECHECK_SECONDS = '30';

/** A turn whose conversation is still to be started waits without spending an attempt. */
function startPending(start?: AgentTriggerLaneTail | null): AgentTriggerExecutionError {
  return new AgentTriggerExecutionError('The conversation has not been started yet.', {
    mode: 'continue',
    certainty: 'definite',
    retryable: true,
    deferWithoutAttempt: true,
    code: 'WATCH_CONVERSATION_PENDING',
    status: 409,
    ...(start?.startBy != null && { startBy: start.startBy }),
    ...(start?.parked && { retryAfter: START_PARKED_RECHECK_SECONDS }),
  });
}

function refused(message: string, retryable: boolean, code: string): AgentTriggerExecutionError {
  return new AgentTriggerExecutionError(message, {
    mode: 'continue',
    certainty: 'definite',
    retryable,
    code,
    status: retryable ? 503 : 404,
  });
}

const HOLDS: Record<Exclude<Unseen, 'unavailable'>, WatchHold> = {
  hidden: 'access_lost',
  unlinked: 'account_unlinked',
  unset: 'account_unset',
};

/**
 * What holds back a watch the `subscribe` tool made, if anything: whether the person may still
 * see what it follows. A hold is kept on the watch, which shows it as paused, and is asked
 * about again for the next event, so a chat goes on by itself once access is back. An answer or
 * a no that could not be had or kept is retried, never taken for a yes and never dropped.
 */
async function heldBack(
  deps: WatchContinueResolverDeps,
  watch: Watch,
): Promise<WatchHold | undefined> {
  if (watch.madeBy == null) return;
  let access: Awaited<ReturnType<People['allowed']>> | undefined;
  try {
    access = await deps.people?.allowed(watch.user, watch.item);
  } catch {
    throw refused('Access is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
  }
  if (access?.ok === true) {
    if (watch.held == null) return;
    try {
      await deps.watches.hold?.(watch.id, watch.user, null);
    } catch (error) {
      // Only what the watch shows is out of date, and its next event clears that.
      logger.warn('[events] A follow still shows as paused', getSafeErrorMetadata(error));
    }
    return;
  }
  const code = access?.code ?? 'unset';
  if (code === 'unavailable')
    throw refused('Access is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
  if (HOLDS[code] === watch.held) return HOLDS[code];
  try {
    await deps.watches.hold?.(watch.id, watch.user, HOLDS[code]);
  } catch {
    throw refused('Watch state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
  }
  return HOLDS[code];
}

/** The watch a subscription's continuation names in its payload, or `undefined`. */
function watchOf(envelope: AgentContinueTriggerEnvelope): string | undefined {
  const payload = envelope.event.payload;
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return;
  const id = (payload as Record<string, unknown>).watch;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** Keep the watch and its lane: queued turns already name this conversation. */
async function recoverStart(
  deps: NonNullable<WatchContinueResolverDeps['recovery']>,
  envelope: AgentContinueTriggerEnvelope,
  watch: Watch & { origin: string },
  subscription: Subscription,
  getGenerationJob: WatchContinueResolverDeps['getGenerationJob'],
): Promise<AgentTriggerContinuePreparation | undefined> {
  const { event } = envelope;
  const provider = describe(watch.item.split(':', 1)[0]);
  const item = eventItem(event.payload);
  const types = item == null ? undefined : provider?.stopEvents?.(item);
  if (
    !claims(watch, subscription) ||
    subscription.group?.only === true ||
    item == null ||
    !types?.includes(event.type)
  )
    return;

  const scope = { id: watch.connection, tenantId: watch.tenantId };
  if (await deps.stops.covers(scope, item, event.occurredAt)) return { status: 'settled' };
  // Stoppable session starts are unbatched. The watch stores the original event ID,
  // while its run key also incorporates the event type.
  const origins = await Promise.all(
    types.map((type) => {
      const key = getAgentTriggerIdempotencyKey({
        ...envelope,
        mode: 'fire',
        deliveryId: watch.origin,
        event: { ...event, id: watch.origin, type },
      });
      return deps.runs.get(
        { subject: { kind: 'subscription', id: watch.subscription }, delivery: { key, event } },
        [
          'status',
          'error',
          'owner',
          'tenantId',
          'conversationId',
          'delivery',
          'revision',
          'stopItem',
        ],
      );
    }),
  );
  const origin = origins.find(
    (run) =>
      run?.status === 'refused' &&
      run.error === 'stopped' &&
      run.owner === watch.user &&
      (run.tenantId ?? null) === (watch.tenantId ?? null) &&
      (run.revision ?? 0) === subscription.revision &&
      run.conversationId == null,
  );
  if (origin == null) return;
  const occurredAt = origin.delivery.at.getTime();
  if (event.occurredAt <= occurredAt) return { status: 'settled' };
  let original = origin.stopItem;
  if (original == null && subscription.group?.by === 'item' && provider?.stopEvents?.(watch.item)) {
    original = watch.item;
  }
  if (original == null && origin.delivery.key != null) {
    // Older broad claims never stored the concrete item on the run. Its exact
    // queued fire can prove it; the new prompt and group key cannot.
    const stored = await deps.getDelivery(origin.delivery.key);
    if (
      stored != null &&
      stored.user === watch.user &&
      (stored.tenantId ?? null) === (watch.tenantId ?? null)
    ) {
      const fire = parseAgentTriggerEnvelope(stored.envelope);
      if (
        fire.mode === 'fire' &&
        fire.run?.conversationId === watch.conversationId &&
        fire.event.id === watch.origin &&
        fire.event.occurredAt === occurredAt &&
        getAgentTriggerIdempotencyKey(fire) === origin.delivery.key
      ) {
        original = eventItem(fire.event.payload);
      }
    }
  }
  if (original == null || provider?.stopEvents?.(original) == null) return;
  // Do not guess a cutoff after its receipt expired, including for a different
  // session in the same group. The candidate's own Stop is checked separately.
  const cutoff = await deps.stops.cutoff(scope, original, occurredAt);
  if (cutoff == null) return;
  if (event.occurredAt <= cutoff) return { status: 'settled' };
  // Read the epoch before rechecking the busy state and absence of a chat. A
  // replacement after this read must lose the existing predecessor CAS.
  const epoch = await deps.getEpoch(watch.conversationId);
  const [active, conversation] = await Promise.all([
    getGenerationJob?.(watch.conversationId),
    deps.getConvo(watch.user, watch.conversationId, { omitMessages: true }),
  ]);
  if (active && generationBusy(active)) return;
  if (conversation != null) return;
  return {
    status: 'ready',
    input: envelope.input,
    parentMessageId: Constants.NO_PARENT as string,
    start: { revision: subscription.revision, stopOrigin: { item: original, occurredAt } },
    expectedPredecessorCreatedAt: epoch,
  };
}

/**
 * Prepares a watched pull request's event as the next turn of the watching conversation. The
 * watch is read again, so one stopped, expired or deleted with its conversation continues
 * nothing; the turn waits while the conversation is still answering an earlier one; and the
 * turn is appended below the conversation's latest reply at the time it runs, never a parent
 * chosen when the event arrived.
 */
export function createWatchContinueResolver(deps: WatchContinueResolverDeps): ContinueResolver {
  return async (envelope): Promise<AgentTriggerContinuePreparation | undefined> => {
    if (envelope.event.source.type !== SUBSCRIPTION_SOURCE) return;
    const id = watchOf(envelope);
    if (id == null)
      throw refused('A subscription continuation names no watch.', false, 'WATCH_GONE');
    const user = envelope.principal.userId;
    let watch: Watch | null;
    try {
      watch = await deps.watches.get(id, user);
    } catch {
      throw refused('Watch state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
    }
    /** Where the start of this conversation stands, for one a group's first event starts. */
    const startState = async () => {
      try {
        const lane = startLane(user, envelope.target.conversationId);
        return await deps.getLast?.(laneKey(envelope.principal, lane));
      } catch {
        throw refused('Watch start state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
      }
    };
    /** Failed for good, though it may still have to be put on record. */
    const failed = (start: Awaited<ReturnType<typeof startState>>) =>
      start?.status === 'dead' || start?.lastError?.retryable === false;
    const gaveUp = (start: Awaited<ReturnType<typeof startState>>) =>
      failed(start) && STARTS_GIVEN_UP.has(start?.lastError?.code ?? '');
    /** Queued, or waiting for a free place, however long that takes. */
    const underway = (start: Awaited<ReturnType<typeof startState>>) =>
      start != null && start.status !== 'succeeded' && !failed(start);
    if (watch == null) {
      const start = await startState();
      if (gaveUp(start)) throw startExpired();
      if (underway(start)) throw startPending(start);
    }
    if (
      watch == null ||
      watch.user !== user ||
      (watch.tenantId ?? null) !== (envelope.principal.tenantId ?? null) ||
      watch.conversationId !== envelope.target.conversationId ||
      watch.agentId !== envelope.target.agentId ||
      watch.subscription !== envelope.event.source.id
    ) {
      throw refused('The watch no longer follows this pull request here.', false, 'WATCH_GONE');
    }
    // A turn queued behind a busy conversation runs later: the owner may have turned watching
    // or the subscription off meanwhile, and then it does not run.
    let subscription: Subscription | null;
    try {
      subscription = await deps.subscriptions.get(watch.subscription, user);
    } catch {
      throw refused('Subscription state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
    }
    if (!governs(watch, subscription)) {
      throw refused('Watching is no longer allowed here.', false, 'WATCH_NOT_ALLOWED');
    }
    if (!matchesWatchRevision(envelope.event.payload, subscription.revision)) {
      throw refused('The subscription changed since this event was routed.', false, 'WATCH_STALE');
    }
    if (deps.getGenerationJob != null) {
      let active;
      try {
        active = await deps.getGenerationJob(watch.conversationId);
      } catch {
        throw refused('Generation state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
      }
      // Also while the last turn has ended but its reply is not written yet: the history would
      // hold no reply to continue, and the turn would be refused for good.
      if (generationBusy(active)) {
        throw new AgentTriggerExecutionError(
          'The conversation is still answering an earlier turn.',
          {
            mode: 'continue',
            certainty: 'definite',
            retryable: true,
            deferWithoutAttempt: true,
            code: 'WATCH_CONVERSATION_BUSY',
            status: 409,
          },
        );
      }
    }
    // The last thing before the turn is made ready: nothing of the event is in the chat yet.
    const hold = await heldBack(deps, watch);
    if (hold != null) return passOver(deps, envelope, HELD_CODES[hold]);
    let latest;
    try {
      [latest] = await deps.getMessages(
        { user, conversationId: watch.conversationId, isCreatedByUser: false },
        'messageId createdAt',
        { sort: { createdAt: -1, _id: -1 }, limit: 1 },
      );
    } catch {
      throw refused('Conversation history is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
    }
    if (latest == null && watch.origin != null) {
      if (deps.recovery != null) {
        let recovered: AgentTriggerContinuePreparation | undefined;
        try {
          recovered = await recoverStart(
            deps.recovery,
            envelope,
            { ...watch, origin: watch.origin },
            subscription,
            deps.getGenerationJob,
          );
        } catch {
          throw refused('Watch start state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
        }
        // A Stop covers the event: nothing continues, and its row says so.
        if (recovered?.status === 'settled') return passOver(deps, envelope, 'WATCH_STOPPED');
        if (recovered != null) return recovered;
      }
      // A group's conversation whose first turn has not answered yet: it may still be retried.
      const start = await startState();
      const settledAt = start?.settledAt?.getTime() ?? Date.parse(watch.createdAt);
      const age = (deps.now ?? Date.now)() - settledAt;
      if (!gaveUp(start) && (underway(start) || age < CLAIM_PENDING_MS)) {
        throw startPending(underway(start) ? start : null);
      }
      // Its first turn never started it: the claim is given up, so the next event starts one.
      try {
        await deps.watches.remove(watch.id, user);
      } catch {
        throw refused('Watch state is temporarily unavailable.', true, 'WATCH_UNAVAILABLE');
      }
      if (gaveUp(start)) throw startExpired();
    }
    if (latest == null) {
      throw refused('The watching conversation has no reply to continue.', false, 'WATCH_GONE');
    }
    return {
      status: 'ready',
      input: watch.instructions ?? envelope.input,
      parentMessageId: latest.messageId,
    };
  };
}

export interface WatchToolHostDeps {
  /** The deployment's config; events are read from the base config alone. */
  getAppConfig: (options: {
    baseOnly: true;
  }) => Promise<{ endpoints?: { agents?: { events?: Partial<EventConfig> } } } | null | undefined>;
  env: Record<string, string | undefined>;
  subscriptions: Pick<Subscriptions, 'list'>;
  connections: Pick<Connections, 'get'>;
  watches: Pick<Watches, 'add' | 'list' | 'remove'>;
  /** The providers whose items can be followed, opened for this host. */
  providers: Pick<Providers, 'refer'>;
  /**
   * Whether the owner may use a connection: one not shared with them is never watched
   * through. Absent, every connection of the tenant is usable, as before sharing.
   */
  usable?: (
    connection: Connection,
    user: { id: string; role?: string; tenantId?: string },
  ) => Promise<boolean>;
}

/** What a run in a conversation is given to follow pull requests: its agent and the two tools. */
export interface RunWatchTools {
  agentId: string;
  tools: GenericTool[];
}

type WatchOwner = { id: string; tenantId?: string; role?: string };

export interface WatchToolHost {
  /** The tools of one run, or nothing where its conversation may follow nothing. */
  (run: {
    user: Pick<IUser, 'id' | 'tenantId' | 'role'>;
    agentId: string;
    conversationId?: string | null;
  }): Promise<RunWatchTools | undefined>;
  /** Looks an item up for a run in another process, whose subscriptions are read again here. */
  locate: (user: WatchOwner, question: LocateQuestion) => Promise<Located>;
}

/**
 * Builds, per run, the `watch` and `unwatch` tools a conversation's agent is offered. Nothing is
 * offered, and nothing is read beyond the config, while events are off; otherwise one read of
 * the owner's subscriptions on the agent decides whether any allows watching. One the agent made
 * with `subscribe` is left to that tool. The providers are opened once for the host, so a
 * provider's tokens are reused across runs.
 */
export function createWatchToolHost(deps: WatchToolHostDeps): WatchToolHost {
  async function open() {
    const events = (await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events;
    const settings = eventSettings(events, deps.env);
    return settings && { events, settings };
  }

  /** The owner's subscriptions on the agent that allow watching. */
  async function allowed(user: WatchOwner, agentId: string): Promise<Subscription[]> {
    const tenantId = user.tenantId ?? null;
    return (await deps.subscriptions.list(user.id, agentId)).filter(
      (subscription) =>
        subscription.madeBy !== 'agent' &&
        allowsWatching(subscription, agentId) &&
        (subscription.tenantId ?? null) === tenantId,
    );
  }

  const connectionOf =
    (user: WatchOwner): LocateDeps['connection'] =>
    async (id) => {
      const found = await deps.connections.get(id);
      if (!found || !deps.usable) return found;
      const owner = {
        id: user.id,
        ...(user.role != null && { role: user.role }),
        ...(user.tenantId != null && { tenantId: user.tenantId }),
      };
      return (await deps.usable(found, owner)) ? found : null;
    };

  const locate: WatchToolHost['locate'] = async (user, { item, agentId }) => {
    const opened = await open();
    if (opened == null) return { ok: false, reason: 'not_accessible' };
    const refer: LocateDeps['refer'] = async (input) =>
      deps.providers.refer(input, opened.settings);
    if (!agentId) return readItem({ refer }, item);
    const subscriptions = await allowed(user, agentId);
    return locateItem({ subscriptions, connection: connectionOf(user), refer }, item);
  };

  return Object.assign(
    async ({ user, agentId, conversationId }: Parameters<WatchToolHost>[0]) => {
      if (!user?.id || !agentId || !conversationId || conversationId === Constants.NEW_CONVO)
        return;
      const opened = await open();
      if (opened == null) return;
      const { events, settings } = opened;
      const tools = createWatchTools({
        owner: { id: user.id, ...(user.tenantId != null && { tenantId: user.tenantId }) },
        agentId,
        conversationId,
        subscriptions: await allowed(user, agentId),
        connection: connectionOf(user),
        refer: async (input) => deps.providers.refer(input, settings),
        find: getRunSecrets()?.find,
        watches: deps.watches,
        settings: async () => watchSettings(events),
      });
      return tools == null ? undefined : { agentId, tools };
    },
    { locate },
  );
}

/** Watches listed at most for one trigger, the latest first. */
const LISTED = 100;

const WATCH_STATUSES: Record<WatchErrorCode, number> = {
  watch_invalid: 400,
  watch_not_found: 404,
  watch_unavailable: 500,
};

class WatchRequestRefusal extends Error {
  constructor(readonly code: WatchErrorCode) {
    super(code);
  }
}

export interface WatchHandlers {
  /** The caller's watches in one conversation or, with `?subscription=`, under one trigger. */
  list: (req: ServerRequest, res: Response) => Promise<void>;
  /** Lets the turns of the caller's watch use the tools its trigger allows. */
  allow: (req: ServerRequest, res: Response) => Promise<void>;
  /** Ends the caller's watch named in the path. */
  remove: (req: ServerRequest, res: Response) => Promise<void>;
}

/**
 * The REST surface an owner sees and stops their conversations' watches through. Every watch
 * it reads or removes is the caller's own, in the caller's tenant; anyone else's answers as if
 * it did not exist.
 */
export function createWatchHandlers(deps: {
  watches: Pick<Watches, 'list' | 'under' | 'get' | 'allow' | 'remove'>;
  /** Each listed watch's governing subscription, so a paused one is not shown as live. */
  subscriptions: Pick<Subscriptions, 'get'>;
}): WatchHandlers {
  const handler =
    (operation: (req: ServerRequest & { user: IUser }, res: Response) => Promise<void>) =>
    async (req: ServerRequest, res: Response): Promise<void> => {
      try {
        if (!req.user?.id) throw new WatchRequestRefusal('watch_not_found');
        await operation(req as ServerRequest & { user: IUser }, res);
      } catch (error) {
        const code = error instanceof WatchRequestRefusal ? error.code : 'watch_unavailable';
        if (!(error instanceof WatchRequestRefusal))
          logger.error('[events] Watch request failed', getSafeErrorMetadata(error));
        res.status(WATCH_STATUSES[code]).json({ code });
      }
    };
  const mine = (watch: Watch | null, user: IUser): watch is Watch =>
    watch != null && (watch.tenantId ?? null) === (user.tenantId ?? null);

  return {
    list: handler(async (req, res) => {
      const { conversationId, subscription } = req.query as Record<string, unknown>;
      const named = subscription ?? conversationId;
      if (typeof named !== 'string' || named === '' || named.length > 200)
        throw new WatchRequestRefusal('watch_invalid');
      const tenantId = req.user.tenantId ?? null;
      const found =
        subscription == null
          ? await deps.watches.list(req.user.id, named)
          : await deps.watches.under(named, req.user.id, LISTED);
      const owned = found.filter((watch) => (watch.tenantId ?? null) === tenantId);
      // One read per governing subscription, however many watches name it.
      const ids = Array.from(new Set(owned.map((watch) => watch.subscription)));
      const governing = new Map(
        await Promise.all(
          ids.map(async (id) => [id, await deps.subscriptions.get(id, req.user.id)] as const),
        ),
      );
      const watches: ListedWatch[] = owned.map((watch) => {
        const paused = pauseOf(watch, governing.get(watch.subscription)) ?? watch.held;
        return paused == null ? watch : { ...watch, paused };
      });
      res.json({ watches });
    }),
    allow: handler(async (req, res) => {
      const { id } = req.params as { id?: string };
      const watch = id ? await deps.watches.get(id, req.user.id) : null;
      const allowed = mine(watch, req.user) && (await deps.watches.allow(watch.id, req.user.id));
      if (!allowed) throw new WatchRequestRefusal('watch_not_found');
      res.json(allowed);
    }),
    remove: handler(async (req, res) => {
      const { id } = req.params as { id?: string };
      if (!id) throw new WatchRequestRefusal('watch_not_found');
      const watch = await deps.watches.get(id, req.user.id);
      if (!mine(watch, req.user) || !(await deps.watches.remove(watch.id, req.user.id)))
        throw new WatchRequestRefusal('watch_not_found');
      res.status(204).end();
    }),
  };
}
