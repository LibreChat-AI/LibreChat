import { z } from 'zod';
import { createHash } from 'node:crypto';
import {
  SUBSCRIBE,
  UNSUBSCRIBE,
  PermissionTypes,
  FIND_SUBSCRIPTIONS,
  refusedPlaceholders,
  SUBSCRIPTION_SHAPES,
  SUBSCRIBE_INSTRUCTIONS_MAX,
  toolNeedsSchema,
  offeredItems,
} from 'librechat-data-provider';
import type {
  AgentEventProvider,
  SubscriptionIdentity,
  ToolNeeds,
  ConfirmRunGrant,
  FollowAccess,
  Subscription,
  Connection,
  Watch,
} from 'librechat-data-provider';
import type {
  Subscriptions,
  Connections,
  AppConfig,
  Watches,
  IRole,
} from '@librechat/data-schemas';
import type {
  AutomationCallerDeps,
  AutomationTools,
  Refused,
  Reply,
  ToolRun,
} from '~/agents/automations/toolkit';
import type { SubscribeLimits } from '~/agents/automations/settings';
import type { PreviewFollow } from '~/agents/automations/approval';
import type { Described, Providers, Referred } from './providers';
import type { RunGrantService } from '~/agents/authority/service';
import type { IJobStore } from '~/stream/interfaces/IJobStore';
import type { GetAppConfigOptions } from '~/app/service';
import type { People, Person, Unseen } from './person';
import type { Followed, Follows } from './provider';
import type { EventSettings } from './settings';
import type { TokenUpkeep } from './handlers';
import type { ServerRequest } from '~/types';
import {
  READ,
  WRITE,
  refuse,
  defineTool,
  createAutomationTools,
} from '~/agents/automations/toolkit';
import { DEFAULT_MAX_PER_USER, eventSettings, followLimits } from './settings';
import { resolveSubscribeToolLimits } from '~/agents/automations/settings';
import { SUBSCRIBE_FAMILY } from '~/agents/automations/approval';
import { RunGrantError } from '~/agents/authority/service';
import { hasChannelName } from '~/agents/responses/person';
import { grantNeeds } from '~/agents/authority/markers';
import { readRunFacts } from '~/agents/automations/run';
import { isChannelMessage } from '~/agents/chat/origin';
import { getRunSecrets } from '~/agents/host/context';
import { RefreshNeeded } from '~/pulls/oauth';
import { ProviderError } from './provider';
import { pauseOf } from './controls';

const PREVIEW_SUBSCRIBE = 'preview_subscribe';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** The most connections asked about one item. The one of the item's own account is asked first. */
const ASKED = 10;
/**
 * What an event is answered under when the agent left no instructions. The subscription's own,
 * which its owner can change in Automations.
 */
const PROMPT =
  'An event arrived about something this chat follows. Go on with what the person asked for here, and tell them briefly what happened. Say so if nothing is left to do.';

const item = z
  .string()
  .max(500)
  .describe('For GitHub: the page URL of a pull request or an issue, or owner/name#number');
const findSchema = z.object({}).strict();
const subscribeSchema = z
  .object({
    item,
    events: z
      .array(z.string())
      .min(1)
      .max(20)
      .optional()
      .describe('Only these event types of `find_subscriptions`. Default: all about the item'),
    instructions: z
      .string()
      .max(SUBSCRIBE_INSTRUCTIONS_MAX)
      .optional()
      .describe('What to do when an event arrives. The event and this chat are shown with it'),
    days: z.number().int().min(1).optional().describe('How long to follow. Default: the longest'),
    bots: z
      .boolean()
      .optional()
      .describe('Also events by bots, such as a review bot. The person sees this on the card'),
    needs: toolNeedsSchema
      .optional()
      .describe(
        'The few tools you need when an event arrives, by the names you call them by, and why in one short sentence. The person decides on the card; naming them allows nothing',
      ),
  })
  .strict();
const approvedSchema = subscribeSchema.extend({
  approvalKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const unsubscribeSchema = z.object({ item }).strict();

export interface SubscribeToolDeps {
  /** The deployment's config; events are read from the base config alone. */
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  env: Record<string, string | undefined>;
  providers: Pick<Providers, 'refer' | 'list'>;
  people: Pick<People, 'see' | 'linked'>;
  connections: Pick<Connections, 'list'>;
  findRolesByNames: (names: string[]) => Promise<Pick<IRole, 'name' | 'permissions'>[]>;
  subscriptions: Pick<Subscriptions, 'adopt' | 'get' | 'list'>;
  watches: Pick<Watches, 'add' | 'list' | 'remove'>;
  /** Whether the person may use a connection: one not shared with them follows nothing. */
  usable: (
    connection: Connection,
    user: { id: string; role?: string; tenantId?: string },
    mode?: 'preview' | 'follow',
  ) => Promise<boolean>;
  /** Asks for a token connection's webhooks to deliver what is followed through it now. */
  changed: TokenUpkeep['changed'];
  getConvo: (userId: string, conversationId: string) => Promise<object | null>;
  /** The service behind Tool access, which stores what the person chose on the card. */
  grants: () => Pick<RunGrantService<SubscriptionIdentity>, 'grant' | 'view' | 'confirm'>;
  /** Where a chat's turn keeps what its person decided. */
  jobs: { getJobStore: () => Pick<IJobStore, 'getJob'> | null | undefined };
  /** The address of the app, for links into Automations. */
  clientUrl?: string;
}

type SubscribeRun = ToolRun<SubscribeLimits>;
type SubscribeArgs = z.output<typeof approvedSchema>;

const linkTo = ({ clientUrl }: SubscribeToolDeps, query: string): string =>
  `${(clientUrl ?? '').replace(/\/+$/, '')}/workspace/automations/activity?${query}`;
const subscriptionLink = (deps: SubscribeToolDeps, id: string): string =>
  linkTo(deps, `subscription=${encodeURIComponent(id)}`);

function personOf({ user }: SubscribeRun): Person {
  const { id, role, tenantId, idOnTheSource } = user;
  return { id, role, tenantId, idOnTheSource };
}

/** The events config as it stands, with the limits a chat follows under in this run. */
interface Setup {
  settings: EventSettings;
  maxPerUser: number;
  allowed: Required<SubscribeLimits>;
}

async function readSetup(deps: SubscribeToolDeps, { limits }: SubscribeRun): Promise<Setup | null> {
  const config = (await deps.getAppConfig({ baseOnly: true })).endpoints?.agents?.events;
  const settings = eventSettings(config, deps.env);
  if (settings == null) return null;
  return {
    settings,
    maxPerUser: config?.maxPerUser ?? DEFAULT_MAX_PER_USER,
    allowed: followLimits(config, limits),
  };
}

const OFF = refuse('events_off', 'This server takes no events at the moment.');
const NO_CHAT = refuse('no_chat', 'This run belongs to no chat that is kept.');
const INVALID = refuse(
  'invalid_item',
  '`item` must name something `find_subscriptions` lists, for GitHub a page URL or owner/name#number.',
);
const LIMIT = refuse(
  'chat_limit_reached',
  'This chat follows as many items as it may. Unsubscribe from one first.',
);
const UNFILLED = refuse(
  'invalid_instructions',
  'Write `instructions` in plain words, without {{placeholders}}. The event is shown with them.',
);
const CHANNEL = refuse(
  'channel_chat',
  'This chat runs in Slack or Discord, and answers to events cannot go there yet. The person can ask for this in a chat in LibreChat.',
);
const NOTHING = refuse('not_following', 'This chat does not follow that item.');

const ACCESS_CHANGED = refuse(
  'access_changed',
  'The tools or their access changed after the person was asked. Nothing was followed. Ask again.',
);

/** What an unconfirmed access means to a person in a chat. */
const UNSEEN: Record<Unseen, string> = {
  unset:
    'This server does not let people connect their account at this service, so it cannot check what the person may see.',
  unlinked:
    'The person’s own account is not connected, or its sign-in has ended. They can connect or reconnect it under Settings, Integrations. Only what they may see there can be followed.',
  hidden:
    "The person's account cannot see this item, or there is none. Private items may need more access for their connected account.",
  unavailable: 'The service cannot be reached at the moment. Try again later.',
};

/**
 * Whether events can come back to this chat. A temporary chat ends, and an API request that
 * stores nothing leaves no chat to continue. The first turn of a chat is still saving it when the
 * agent calls a tool right away.
 */
async function isKept(deps: SubscribeToolDeps, run: SubscribeRun): Promise<boolean> {
  const { user, conversationId } = run;
  if (!conversationId || run.isKept === false) return false;
  if (run.isKept) return true;
  const chat = await deps.getConvo(user.id, conversationId);
  if (chat == null) return run.savesChat === true;
  return !('isTemporary' in chat && chat.isTemporary === true);
}

/**
 * A connection of the person's tenant that receives the item's events and that they may use.
 * `unwatched`: a connected account is there, but no webhook of it covers the item.
 */
async function findConnection(
  deps: SubscribeToolDeps,
  user: Person,
  { provider, reference, watch }: Referred,
  kind: string,
  preview?: boolean,
): Promise<
  { connection: Connection; found: Followed | null } | 'none' | 'unwatched' | 'unavailable'
> {
  if (watch == null) return 'none';
  const { id, role, tenantId } = user;
  const owner = reference.split('/', 1)[0].toLowerCase();
  const isOwn = ({ account }: Connection) => account.name.toLowerCase() === owner;
  const active = (await deps.connections.list())
    .filter((entry) => entry.provider === provider && entry.status === 'active')
    .sort((a, b) => Number(isOwn(b)) - Number(isOwn(a)));
  let isDown = false;
  let isUnwatched = false;
  let asked = 0;
  for (const connection of active) {
    if (asked === ASKED) break;
    if (
      !(await deps.usable(
        connection,
        { id, role: role ?? undefined, tenantId },
        preview ? 'preview' : 'follow',
      ))
    )
      continue;
    asked++;
    try {
      const found = await watch.find(connection.installation, reference, kind, preview);
      if (found.ok) return { connection, found: found.value };
      isDown ||= found.error.code === 'limited';
      isUnwatched ||= connection.kind === 'github_token' && found.error.code === 'missing';
    } catch (error) {
      if (preview && error instanceof RefreshNeeded) {
        // The person's sight and the connection's saved hook coverage are known.
        // Keep the same connection priority and trigger terms as execution, which can rotate.
        return { connection, found: null };
      }
      if (!(error instanceof ProviderError)) throw error;
      isDown = true;
    }
  }
  if (isDown) return 'unavailable';
  return isUnwatched ? 'unwatched' : 'none';
}

/** Those of the provider's events the arguments ask for, or the types it has for this kind. */
function readEvents(
  { events }: SubscribeArgs,
  known: readonly string[],
): { types?: string[] } | Refused {
  if (events == null) return {};
  const unknown = events.filter((type) => !known.includes(type));
  if (unknown.length > 0) {
    return refuse('invalid_events', `Events about this item: ${known.join(', ')}.`);
  }
  return { types: [...new Set(events)] };
}

const everyEvent = ({ kinds }: Follows): string[] => [
  ...new Set(Object.values(kinds).flatMap(({ events }) => Object.keys(events))),
];

function shown(watch: Watch): Record<string, unknown> {
  return {
    item: watch.label,
    ...(watch.url != null && { url: watch.url }),
    until: watch.expiresAt.slice(0, 10),
    ...(watch.events != null && { events: watch.events }),
    ...(watch.instructions != null && { instructions: watch.instructions }),
  };
}

/** Which events a subscription, as its owner has set it by now, keeps from the chats under it. */
function undelivered({ actors, when }: Subscription, bots: boolean): string | undefined {
  const left = [
    ...(bots ? [] : ['by bots']),
    ...(actors === 'write' ? ['by people who may not write to the repository'] : []),
    ...(when == null ? [] : ['that do not meet the conditions the person set at the link']),
  ];
  return left.length === 0 ? undefined : `Events ${left.join(', and ')}.`;
}

/** The person's yes to this very call, with the tool access they chose. Never read from arguments. */
async function readApproval(
  { jobs }: SubscribeToolDeps,
  { user, conversationId, toolCallId, preview }: SubscribeRun,
): Promise<{ access?: FollowAccess } | undefined> {
  if (preview || !conversationId || !toolCallId) return undefined;
  const job = await jobs.getJobStore()?.getJob(conversationId);
  if (job?.userId !== user.id) return undefined;
  const decided = job.resolvedToolApprovals?.find((entry) => entry.toolCallId === toolCallId);
  return decided?.approval.decision === 'approve' ? { access: decided.access } : undefined;
}

/** What the agent asked for that the person did not turn down: leaving a tool out is an answer. */
function openNeeds(asked?: ToolNeeds, access?: FollowAccess): ToolNeeds | undefined {
  if (!asked || access === 'none' || access === 'keep') return undefined;
  const needs = grantNeeds(asked);
  const chosen = access?.tools;
  const tools = chosen
    ? offeredItems(needs.tools, chosen).filter((tool) => chosen.includes(tool))
    : needs.tools;
  return tools.length > 0 ? { ...needs, tools } : undefined;
}

const sameTools = (left: readonly string[], right: readonly string[]): boolean =>
  new Set(left).size === new Set(right).size && left.every((tool) => right.includes(tool));

/** Calls of one batch run one after another, so the same hours end a little later in each. */
const BATCH_MS = 5 * 60_000;
const ACCESS_TRIES = 3;

/**
 * Has the trigger allow what the person chose, for as long as the card said. Where the same tools
 * are allowed by now (stored as the trigger was made, by another card of the same batch, or by
 * this call run before) they are kept, and only made to last longer where they would end sooner.
 * False when what the person saw no longer holds.
 */
async function storeAccess(
  grants: ReturnType<SubscribeToolDeps['grants']>,
  identity: SubscriptionIdentity,
  choice: ConfirmRunGrant,
  isStored: boolean,
): Promise<boolean> {
  const confirm = async (basis: Partial<ConfirmRunGrant>): Promise<boolean> => {
    try {
      await grants.confirm(identity, { ...choice, ...basis });
      return true;
    } catch (error) {
      if (!(error instanceof RunGrantError)) throw error;
      return false;
    }
  };
  let view = isStored ? await grants.view(identity) : undefined;
  if (view?.revision == null) {
    if (await confirm(view?.offer ? { offerDigest: view.offer.digest } : {})) return true;
    view = undefined;
  }
  for (let tries = 0; tries < ACCESS_TRIES; tries++) {
    const { state, tools, offer, revision, expiresAtMs } = view ?? (await grants.view(identity));
    if (state !== 'active' || !sameTools(tools.allowed, choice.tools ?? [])) return false;
    const endsAt = Date.now() + choice.lifetimeHours * HOUR_MS;
    if ((expiresAtMs ?? 0) + BATCH_MS >= endsAt) return true;
    if (!offer) return false;
    if (await confirm({ offerDigest: offer.digest, expectedRevision: revision })) return true;
    view = undefined;
  }
  return false;
}

const sameItem = (watch: Watch, reference: string): boolean =>
  watch.label.toLowerCase() === reference.toLowerCase();

/** The trigger adopt would reuse, without creating one or changing its hourly cap. */
async function previewTrigger(
  deps: SubscribeToolDeps,
  owner: string,
  agentId: string,
  connection: string,
  max: number,
): Promise<Subscription | 'limit' | undefined> {
  const all = await deps.subscriptions.list(owner);
  return (
    all.find(
      (row) => row.madeBy === 'agent' && row.agentId === agentId && row.connection === connection,
    ) ?? (all.length >= max ? 'limit' : undefined)
  );
}

async function subscribe(
  deps: SubscribeToolDeps,
  run: SubscribeRun,
  args: SubscribeArgs,
): Promise<Reply> {
  const { agentId, conversationId, limits } = run;
  const user = personOf(run);
  const { id: userId } = user;
  if (!conversationId || !(await isKept(deps, run))) return NO_CHAT;
  const setup = await readSetup(deps, run);
  if (setup == null) return OFF;
  const { settings, allowed } = setup;
  const named = deps.providers.refer(args.item, settings, 'followable');
  const service = named && describeFor(deps, settings, named.provider);
  if (named == null || service?.follows == null) return INVALID;
  const { follows } = service;

  const instructions = args.instructions?.trim();
  if (instructions && refusedPlaceholders(instructions, named.provider).length > 0) {
    return UNFILLED;
  }

  const seen = await deps.people.see(
    user,
    named.provider,
    { reference: named.reference },
    run.preview,
  );
  if (!seen.ok) {
    if (seen.error.recovery === 'reconnect') {
      return refuse(
        'unlinked',
        'GitHub refused the sign-in. Reconnect your account under Settings, Integrations, then try again.',
      );
    }
    if (seen.error.recovery === 'refresh') {
      return refuse(
        'refresh_needed',
        run.isShared
          ? 'Refresh your GitHub sign-in in a private chat with `find_subscriptions`, or reconnect under Settings, Integrations.'
          : 'Call `find_subscriptions` to refresh the GitHub sign-in, then try once more. If this persists, reconnect under Settings, Integrations.',
      );
    }
    return refuse(seen.error.code, UNSEEN[seen.error.code]);
  }
  const { kind, reference } = seen.value;
  const known = Object.keys(follows.kinds[kind]?.events ?? {});
  const events = readEvents(args, known);
  if ('error' in events) return events;

  const held = await deps.watches.list(userId, conversationId);
  const existing = held.find((watch) => sameItem(watch, reference));
  if (existing != null && existing.madeBy == null) {
    return {
      following: shown(existing),
      note: 'This chat follows it already, through an event trigger the person manages in Automations. Nothing was changed.',
      link: subscriptionLink(deps, existing.subscription),
    };
  }
  if (existing == null && held.length >= allowed.maxPerChat) return LIMIT;

  const match = await findConnection(deps, user, { ...named, reference }, kind, run.preview);
  if (match === 'unavailable') return refuse('unavailable', UNSEEN.unavailable);
  if (match === 'unwatched') {
    return refuse(
      'not_connected',
      `The person can see it, but no ${service.title} connection that they may use here sends this repository's events. A connected account sends them only while its sign-in works, and only for repositories with an event trigger. The person can reconnect it under Settings, Integrations if it has ended, or add a trigger for this repository in Automations, then ask again: ${linkTo(deps, '')}`,
    );
  }
  if (match === 'none') {
    return refuse(
      'not_connected',
      `The person can see it, but no ${service.title} connection that they may use here receives its events. Whoever manages it can connect it: ${linkTo(deps, 'tab=connections')}`,
    );
  }
  const { connection, found } = match;
  const approval = await readApproval(deps, run);
  const mayAddBots = SUBSCRIPTION_SHAPES[named.provider].bots && args.bots === true;
  const days = Math.min(args.days ?? allowed.maxDays, allowed.maxDays);
  const draft = {
    agentId,
    connection: connection.id,
    events: everyEvent(follows),
    target: 'new',
    prompt: PROMPT,
    actors: SUBSCRIPTION_SHAPES[named.provider].actors.includes('write') ? 'write' : 'any',
    bots: false,
    group: { by: 'item', only: true },
    watch: true,
    enabled: true,
    ...(limits.maxPerHour != null && { cap: { perHour: limits.maxPerHour } }),
  } as const;
  // The SDK restores approved arguments on resume. This key can only restrict a call.
  // A new trigger and its unedited defaults must agree when two follows race to create it.
  const key = (trigger?: Subscription) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          agentId,
          connection.id,
          days,
          trigger?.revision ? [trigger.id, trigger.revision] : null,
        ]),
      )
      .digest('hex');
  const changed = () => refuse('follow_changed', 'The follow settings changed. Ask again.');
  if (args.approvalKey) {
    const current = await previewTrigger(deps, userId, agentId, connection.id, setup.maxPerUser);
    if (current !== 'limit' && key(current) !== args.approvalKey) return changed();
  }
  const choice = typeof approval?.access === 'object' ? approval.access : undefined;
  const identity = (id: string): SubscriptionIdentity => ({
    subscriptionId: id,
    ownerId: userId,
    tenantId: user.tenantId ?? null,
    agentId,
    invocationMode: 'delegated',
  });
  // Made from the offer for a trigger that was not there yet, and stored in the same insert, so a
  // choice that no longer holds leaves no trigger behind.
  const grant =
    choice?.expectedRevision === null
      ? await deps
          .grants()
          .grant(identity('draft'), choice)
          .catch((error: unknown) => {
            if (error instanceof RunGrantError) return undefined;
            throw error;
          })
      : undefined;
  if (
    choice?.expectedRevision === null &&
    !grant &&
    (await previewTrigger(deps, userId, agentId, connection.id, setup.maxPerUser)) == null
  ) {
    return ACCESS_CHANGED;
  }
  const subscription =
    run.preview || !found
      ? await previewTrigger(deps, userId, agentId, connection.id, setup.maxPerUser)
      : await deps.subscriptions.adopt(userId, draft, setup.maxPerUser, grant);
  if (subscription === 'limit') {
    return refuse(
      'person_limit_reached',
      `The person has as many event triggers as they may. They can remove one: ${linkTo(deps, '')}`,
    );
  }
  if (args.approvalKey && key(subscription) !== args.approvalKey) return changed();
  if (subscription != null && (!subscription.enabled || !subscription.watch)) {
    const link = subscriptionLink(deps, subscription.id);
    return refuse('turned_off', `Following from chats is turned off for you. To allow it: ${link}`);
  }
  if (run.preview || subscription == null || !found) {
    // Explicit watches route by their own event selection, independent of the trigger's list.
    const types = events.types ?? known;
    const { actors, bots } = subscription ?? draft;
    const actorless = types.filter((type) => service.actorless?.some((event) => event === type));
    const onlyChecks = actorless.length === types.length;
    return {
      approvalKey: key(subscription),
      terms: {
        days,
        actors: onlyChecks ? 'any' : actors,
        bots: onlyChecks || bots || mayAddBots,
        ...(!onlyChecks && subscription && !bots && mayAddBots && { botsAdded: true }),
        agentId,
        ...(subscription && { subscription: subscription.id }),
        ...(subscription?.when && { conditions: true }),
        ...(actorless.includes('github.check_suite.completed') && { checks: true }),
      },
    };
  }
  if (
    choice &&
    !(await storeAccess(deps.grants(), identity(subscription.id), choice, grant != null))
  ) {
    return ACCESS_CHANGED;
  }
  const needs = openNeeds(args.needs, approval?.access);
  const link = subscriptionLink(deps, subscription.id);
  const added = await deps.watches.add(
    userId,
    {
      conversationId,
      agentId,
      subscription: subscription.id,
      connection: connection.id,
      madeBy: 'agent',
      item: found.item,
      label: found.label,
      ...(found.url != null && { url: found.url }),
      ...(instructions && { instructions }),
      ...(events.types != null && { events: events.types }),
      ...(approval && { bots: mayAddBots, needs: needs ?? null }),
      ...(approval?.access != null && { tools: approval.access !== 'none' }),
      // Without a card nobody was asked, so only what the agent needs is kept, to offer later.
      ...(!approval && needs && { needs }),
    },
    {
      max: allowed.maxPerChat,
      ttlMs: days * DAY_MS,
    },
  );
  if (!added.ok) return LIMIT;
  // The webhook that covers the item may have been made for a trigger that needs fewer events.
  if (connection.kind === 'github_token') await deps.changed(connection.id);
  const missing = undelivered(subscription, subscription.bots || added.value.bots === true);
  return {
    subscribed: shown(added.value),
    ...(!added.created && { renewed: true }),
    in_those_turns:
      added.value.tools === false
        ? 'You can read the event and answer in this chat. The person chose no tools for this item.'
        : 'You can read the event and answer in this chat, with only the tools the person allowed for it: on the card, under an event here, or at the link. Tell them if the task needs more.',
    ...(missing != null && { not_delivered: missing }),
    link,
  };
}

async function unsubscribe(
  deps: SubscribeToolDeps,
  run: SubscribeRun,
  args: z.output<typeof unsubscribeSchema>,
): Promise<Reply> {
  const { conversationId, user } = run;
  if (!conversationId) return NO_CHAT;
  const setup = await readSetup(deps, run);
  if (setup == null) return OFF;
  const named = deps.providers.refer(args.item, setup.settings, 'followable');
  if (named == null) return INVALID;
  const held = await deps.watches.list(user.id, conversationId);
  const watch = held.find((entry) => sameItem(entry, named.reference));
  if (watch == null || !(await deps.watches.remove(watch.id, user.id))) return NOTHING;
  return { unsubscribed: watch.label };
}

function describeFor(
  { providers }: SubscribeToolDeps,
  settings: EventSettings,
  name: AgentEventProvider,
): Described | undefined {
  return providers.list(settings).find(({ provider }) => provider.name === name)?.provider;
}

const ACCOUNTS: Record<Awaited<ReturnType<People['linked']>>, string> = {
  linked: 'connected',
  unlinked:
    'not connected, or signed out: the person connects or reconnects it under Settings, Integrations',
  unset: 'cannot be connected on this server',
  unavailable: 'cannot be checked at the moment',
};

async function find(deps: SubscribeToolDeps, run: SubscribeRun): Promise<Reply> {
  const { conversationId, noCreate } = run;
  const setup = await readSetup(deps, run);
  if (setup == null) return OFF;
  const user = personOf(run);
  const { id, role, tenantId } = user;
  const [all, held] = await Promise.all([
    deps.connections.list(),
    conversationId ? deps.watches.list(id, conversationId) : [],
  ]);
  const usable = await Promise.all(
    all.map((entry) =>
      entry.status === 'active' && entry.provider in SUBSCRIPTION_SHAPES
        ? deps.usable(entry, { id, role: role ?? undefined, tenantId })
        : false,
    ),
  );
  const connections = all.filter((_, index) => usable[index]);
  /** Where others read the answer, what the person has connected is their own business. */
  const isPrivate = !run.isShared;
  const services = await Promise.all(
    deps.providers.list(setup.settings).flatMap(({ provider }) => {
      const { follows, name, title } = provider;
      if (follows == null) return [];
      const accounts = connections
        .filter((entry) => entry.provider === name)
        .map(({ account }) => account.name);
      return [
        (async () => ({
          service: title,
          item: follows.named,
          kinds: Object.values(follows.kinds).map((kind) => ({
            kind: kind.name,
            events: kind.events,
          })),
          ...(accounts.length === 0 && {
            not_connected: `Nothing sends events here yet. Whoever manages it can connect it: ${linkTo(deps, 'tab=connections')}`,
          }),
          ...(isPrivate && {
            ...(accounts.length > 0 && { receives_from: accounts.slice(0, 20) }),
            account_of_the_person: ACCOUNTS[await deps.people.linked(user, name)],
          }),
        }))(),
      ];
    }),
  );
  const governing = new Map(
    await Promise.all(
      [...new Set(held.map((watch) => watch.subscription))].map(
        async (key) => [key, await deps.subscriptions.get(key, id)] as const,
      ),
    ),
  );
  return {
    services,
    this_chat_follows: held.map((watch) => {
      const paused = pauseOf(watch, governing.get(watch.subscription)) ?? watch.held;
      return { ...shown(watch), ...(paused != null && { paused }) };
    }),
    limits: {
      items_a_chat: setup.allowed.maxPerChat,
      days: setup.allowed.maxDays,
      runs_an_hour: setup.allowed.maxPerHour,
    },
    ...(noCreate && { cannot_subscribe: noCreate }),
  };
}

const tools: AutomationTools<SubscribeToolDeps> = createAutomationTools<
  SubscribeToolDeps,
  SubscribeLimits
>({
  family: SUBSCRIBE_FAMILY,
  preview: {
    name: PREVIEW_SUBSCRIBE,
    role:
      ({ findRolesByNames }) =>
      async (name) =>
        (await findRolesByNames([name])).find((role) => role.name === name) ?? null,
  },
  permissionType: PermissionTypes.AGENT_EVENTS,
  list: FIND_SUBSCRIPTIONS,
  tools: [
    defineTool(SUBSCRIBE_FAMILY, {
      name: FIND_SUBSCRIPTIONS,
      schema: findSchema,
      permissions: READ,
      run: find,
    }),
    defineTool(SUBSCRIBE_FAMILY, {
      name: SUBSCRIBE,
      schema: approvedSchema,
      publicSchema: subscribeSchema,
      permissions: WRITE,
      run: subscribe,
    }),
    /** Stopping takes no more than the button that stops it does. */
    defineTool(SUBSCRIBE_FAMILY, {
      name: UNSUBSCRIBE,
      schema: unsubscribeSchema,
      permissions: READ,
      run: unsubscribe,
    }),
  ],
  limits: (config, agent) =>
    resolveSubscribeToolLimits(config?.endpoints?.agents?.subscribe, agent),
  /** An event's answer goes to the chat LibreChat keeps, which nobody in a channel looks at. */
  stops: (req) => (isChannelMessage(req) || hasChannelName(req) ? CHANNEL.error : undefined),
  words: {
    unattended: 'A scheduled or event-started run may subscribe to nothing.',
    delegated:
      'A delegated API key may not subscribe to events. Set up an event trigger in Automations.',
    blocked: 'Subscribing needs approval, and approvals are turned off on this server.',
    role: "The person's role may not subscribe to events.",
    nobody:
      'Subscribing asks the person first, which this kind of chat cannot do. They can set up an event trigger in Automations, or an administrator can allow it.',
  },
});

export const registerSubscribeTools: AutomationTools<SubscribeToolDeps>['register'] =
  tools.register;
export const createSubscribeCaller: AutomationTools<SubscribeToolDeps>['createCaller'] =
  tools.createCaller;
export const createSubscribeToolResolver: AutomationTools<SubscribeToolDeps>['createResolver'] =
  tools.createResolver;

/** The web process owns both the person's account and the connection. */
export function createFollowPreview(
  req: ServerRequest,
  deps: Omit<AutomationCallerDeps<SubscribeToolDeps>, 'app'>,
): PreviewFollow {
  return async ({ agentId, conversationId, args, limits, signal }) => {
    if (!req.user?.id) return refuse('not_permitted', 'No signed-in user.');
    const parsed = subscribeSchema.safeParse(args);
    if (!parsed.success)
      return refuse('invalid_arguments', 'Check the item, events, instructions and days.');
    const call = {
      ...readRunFacts(req),
      agentId,
      conversationId,
      args: parsed.data,
      limits: limits ?? {},
      tool: PREVIEW_SUBSCRIBE,
    };
    const secrets = getRunSecrets();
    if (secrets) return secrets.automate(call, signal);
    return createSubscribeCaller({ ...deps, app: req.app })(req.user, call);
  };
}
