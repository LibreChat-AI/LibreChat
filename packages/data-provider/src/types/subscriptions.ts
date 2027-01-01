import { z } from 'zod';
import type { ConnectionProvider, ConnectionKind } from './connections';
import type { CodeWorkspaceSelection } from '../code/workspace';
import type { SubscriptionWhen } from '../events/fields';
import type { ScheduleRunStatus } from './schedules';
import type { RunGrantView } from './runGrant';
import { isCodeWorkspaceSelections, MAX_AGENT_CODE_ENVIRONMENT_CHOICES } from '../code/workspace';
import { renewRunGrantSchema, scheduleAuthorizationSchema } from './runGrant';
import { subscriptionWhenSchema } from '../events/fields';
import { partialWithoutDefaults } from '../zod';

/**
 * Whose events may start a run: accounts linked to a user here, accounts with write access
 * to the item's repository, or anyone.
 */
export const subscriptionActors = ['linked', 'write', 'any'] as const;
export type SubscriptionActors = (typeof subscriptionActors)[number];

/** The tools behind the `subscribe` capability. */
export const FIND_SUBSCRIPTIONS = 'find_subscriptions';
export const SUBSCRIBE = 'subscribe';
export const UNSUBSCRIBE = 'unsubscribe';
/** Starts the description of a `subscribe` approval, before the name of the agent. The agent
 *  reads it too, as the answer to a call that the person refused. */
export const SUBSCRIBE_AGENT_LABEL = 'Follows only with approval. Agent: ';
export const followTermsSchema = z.object({
  days: z.number().int().positive(),
  actors: z.enum(subscriptionActors),
  bots: z.boolean(),
  checks: z.boolean().optional(),
  conditions: z.boolean().optional(),
  /** The trigger lets no bots in; the yes lets them in for this item alone. */
  botsAdded: z.boolean().optional(),
  agentId: z.string().optional(),
  /** The trigger the item would come under, where there is one already. */
  subscription: z.string().optional(),
});
export type FollowTerms = z.infer<typeof followTermsSchema>;

/** Keep the terms before the free-form name, so a name cannot supply or override them. */
export function subscribeReason(agent: string, terms: FollowTerms): string {
  const conditions = terms.conditions ? ' Conditions apply.' : '';
  const added = terms.botsAdded ? ' Bots added.' : '';
  const ids = [terms.agentId, terms.subscription].filter((id) => id != null);
  const refs =
    ids.length > 0 && ids.every((id) => /^[\w-]+$/.test(id)) ? ` Ids: ${ids.join(' ')}.` : '';
  return `Follow for ${terms.days} ${terms.days === 1 ? 'day' : 'days'}. Actors: ${terms.actors}. Bots: ${terms.bots ? 'yes' : 'no'}.${terms.checks ? ' Checks exempt.' : ''}${conditions}${added}${refs} Agent: ${agent}`;
}

export function readSubscribeReason(
  text?: string,
): { agent: string; terms?: FollowTerms } | undefined {
  if (text == null) return;
  if (text.startsWith(SUBSCRIBE_AGENT_LABEL))
    return { agent: text.slice(SUBSCRIBE_AGENT_LABEL.length) };
  const match =
    /^Follow for (\d+) days?\. Actors: (write|linked|any)\. Bots: (yes|no)\.( Checks exempt\.)?( Conditions apply\.)?( Bots added\.)?(?: Ids: ([\w-]+)(?: ([\w-]+))?\.)? Agent: /.exec(
      text,
    );
  if (!match) return;
  const terms = followTermsSchema.safeParse({
    days: Number(match[1]),
    actors: match[2],
    bots: match[3] === 'yes',
    ...(match[4] && { checks: true }),
    ...(match[5] && { conditions: true }),
    ...(match[6] && { botsAdded: true }),
    ...(match[7] && { agentId: match[7] }),
    ...(match[8] && { subscription: match[8] }),
  });
  if (terms.success) return { agent: text.slice(match[0].length), terms: terms.data };
}

/** The tools an agent says it needs for an item's events, and why. Naming them allows nothing. */
export const toolNeedsSchema = z
  .object({
    tools: z.array(z.string().trim().min(1).max(256)).min(1).max(50),
    why: z.string().max(300).optional(),
  })
  .strict();
export type ToolNeeds = z.infer<typeof toolNeedsSchema>;

/** Longest instructions an agent may leave itself for the events of one item. */
export const SUBSCRIBE_INSTRUCTIONS_MAX = 2000;

/**
 * Where a subscription's turn lands: a new conversation. Which conversation is `group`'s
 * choice; this stays as the stored shape every subscription has.
 */
export const subscriptionTargets = ['new'] as const;
export type SubscriptionTarget = (typeof subscriptionTargets)[number];

/**
 * Bounds on what one subscription stores. They keep a row and its index entries small; the
 * limits an operator sets on run volume are applied where runs are admitted.
 */
export const SUBSCRIPTION_ID_MAX_LENGTH = 256;
export const SUBSCRIPTION_EVENTS_MAX = 32;
export const SUBSCRIPTION_EVENT_MAX_LENGTH = 128;
export const SUBSCRIPTION_FILTER_MAX = 50;
export const SUBSCRIPTION_FILTER_MAX_LENGTH = 256;
export const SUBSCRIPTION_PROMPT_MAX_LENGTH = 32000;
export const SUBSCRIPTION_CAP_MAX = 1000;
export const SUBSCRIPTION_WINDOW_MAX_MS = 60 * 60 * 1000;

const unique = (values: string[]): string[] => Array.from(new Set(values));

const subscriptionFilterSchema = z
  .array(z.string().trim().min(1).max(SUBSCRIPTION_FILTER_MAX_LENGTH))
  .min(1)
  .max(SUBSCRIPTION_FILTER_MAX)
  .transform(unique);

/**
 * A webhook sender's own name for an event, such as `invoice.paid`: a short plain token. The
 * same shape is what a delivery's type must have to be matched at all.
 */
export const SUBSCRIPTION_TYPE_MAX_LENGTH = 128;
const TYPE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;

/** Whether a sender's event name is one a `types` entry can match. */
export function isSubscriptionType(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= SUBSCRIPTION_TYPE_MAX_LENGTH && TYPE.test(value)
  );
}

/**
 * The `types` dimension of a webhook subscription's filters: the sender's event names it acts
 * on. An entry is an exact name, or a name's beginning followed by `*` for every name that
 * starts so (`invoice.*`).
 */
export const subscriptionTypesSchema = z
  .array(
    z
      .string()
      .trim()
      .refine((entry) => isSubscriptionType(entry.endsWith('*') ? entry.slice(0, -1) : entry)),
  )
  .min(1)
  .max(SUBSCRIPTION_FILTER_MAX)
  .transform(unique);

/**
 * Whether a delivery of the sender's type `kind` passes a `types` dimension. Like every
 * dimension, one left out does not narrow. One that is given needs a type to match, so a
 * delivery that names none does not pass it. Names are compared exactly, case included.
 */
export function typeHolds(types: readonly string[] | undefined, kind: string | undefined): boolean {
  if (types == null) {
    return true;
  }
  if (kind == null) {
    return false;
  }
  return types.some((entry) =>
    entry.endsWith('*') ? kind.startsWith(entry.slice(0, -1)) : kind === entry,
  );
}

/**
 * Narrows the events a subscription acts on. A dimension left out does not narrow; one that
 * is given matches an event whose value is any of its entries. Which dimensions a subscription
 * may set depends on its connection's provider: see `SUBSCRIPTION_SHAPES`.
 */
export const subscriptionFiltersSchema = z
  .object({
    repositories: subscriptionFilterSchema.optional(),
    branches: subscriptionFilterSchema.optional(),
    labels: subscriptionFilterSchema.optional(),
    types: subscriptionTypesSchema.optional(),
    /** A team's key, such as `ENG`, or its id. */
    teams: subscriptionFilterSchema.optional(),
    /** A workflow state by the name its workspace gave it, such as `In Review`. */
    states: subscriptionFilterSchema.optional(),
  })
  .strict();
export type SubscriptionFilters = z.infer<typeof subscriptionFiltersSchema>;

/** A dimension a subscription's filters may set. */
export type SubscriptionFilterKey = keyof SubscriptionFilters;

/** Every filter dimension, in the order an editor lists them. */
export const subscriptionFilterKeys = Object.keys(
  subscriptionFiltersSchema.shape,
) as SubscriptionFilterKey[];

/**
 * What a subscription on one provider's connection may set: the filter dimensions its events
 * carry, the rules for who may start a run it accepts, and whether it may let bots in, gather a
 * burst into one turn, or let the agent follow an item. The server refuses anything else.
 */
export interface SubscriptionShape {
  filters: SubscriptionFilterKey[];
  /**
   * What its runs may be grouped into one conversation by, the first being how a new
   * subscription's are when it does not say. Absent from a server that predates grouping:
   * every run then starts a new conversation, and grouping is neither offered nor sent.
   */
  groups?: SubscriptionGroupBy[];
  actors: SubscriptionActors[];
  bots: boolean;
  window: boolean;
  /** The server supports gathering across the items in one conversation group. */
  groupWindow?: boolean;
  /** This server stores workspace choices for new chats started by an automation. */
  codeWorkspaces?: boolean;
  /** This deployment accepts a project for new automation chats. */
  projectSelection?: boolean;
  watch: boolean;
  /**
   * Whether a subscription may hold conditions (`when`). Absent from a server that does not
   * know them, which refuses a subscription that sets any.
   */
  conditions?: boolean;
  /**
   * Whether a subscription may ask for its run's answer to be posted back where the event came
   * from (`after: [{ kind: 'reply' }]`). Absent from a server that does not post replies, which
   * refuses a subscription that asks for one.
   */
  reply?: boolean;
}

/**
 * Each provider's shape. A repository host's events name a repository, a branch, labels and
 * the account that caused them. A webhook source's events are about no item and name nobody:
 * its subscription narrows on the sender's own types, and holding the source's secret is the
 * trust, so it lets anyone in and follows and gathers nothing.
 */
export const SUBSCRIPTION_SHAPES: Readonly<Record<ConnectionProvider, SubscriptionShape>> = {
  github: {
    filters: ['repositories', 'branches', 'labels'],
    groups: ['item', 'event', 'repository', 'single'],
    actors: [...subscriptionActors],
    bots: true,
    window: true,
    groupWindow: true,
    codeWorkspaces: true,
    watch: true,
    conditions: true,
    reply: true,
  },
  webhook: {
    filters: ['types'],
    groups: ['event', 'single'],
    actors: ['any'],
    bots: false,
    window: false,
    codeWorkspaces: true,
    watch: false,
    conditions: true,
    reply: false,
  },
  // An issue tracker's events name a team, labels and a workflow state, and the member or app
  // that caused them. `write` is a full member of the workspace, as Linear answers it. Its
  // events are grouped by issue, or by team where a repository host groups by repository.
  linear: {
    filters: ['teams', 'labels', 'states'],
    groups: ['item', 'event', 'repository', 'single'],
    actors: ['write', 'any'],
    bots: true,
    window: false,
    codeWorkspaces: true,
    watch: false,
    conditions: true,
    reply: true,
  },
};

/**
 * What a subscription on this connection may set: its provider's shape, less what the
 * connection's kind cannot do. A GitHub token connection posts no replies: a comment made in
 * the token's account would read as that person's own, and would wake their own subscriptions.
 */
export function subscriptionShape(connection: {
  provider: ConnectionProvider;
  kind?: ConnectionKind;
}): SubscriptionShape {
  const shape = SUBSCRIPTION_SHAPES[connection.provider];
  return connection.kind === 'github_token' ? { ...shape, reply: false } : shape;
}

/** Event types, as the provider's catalog names them. */
export const subscriptionEventsSchema = z
  .array(z.string().trim().min(1).max(SUBSCRIPTION_EVENT_MAX_LENGTH))
  .min(1)
  .max(SUBSCRIPTION_EVENTS_MAX)
  .transform(unique);

/** Most runs the subscription may start in an hour. */
export const subscriptionCapSchema = z
  .object({ perHour: z.number().int().min(1).max(SUBSCRIPTION_CAP_MAX) })
  .strict();
export type SubscriptionCap = z.infer<typeof subscriptionCapSchema>;

/**
 * What a subscription's runs are grouped into one conversation by:
 * - `item`: the pull request or issue an event is about.
 * - `event`: nothing; every event starts a conversation of its own.
 * - `repository`: the repository an event happened in, or the team for an issue tracker.
 * - `single`: the subscription; all of its runs go to one conversation.
 * An event that does not name what its subscription groups by, such as an event about no item,
 * starts a conversation of its own, as under `event`.
 *
 * A later `custom` grouping takes a key template here, `{ by: 'custom', key: '<template>' }`,
 * derived by the same provider hook; nothing else about the stored shape changes.
 */
export const subscriptionGroupBys = ['item', 'event', 'repository', 'single'] as const;
export type SubscriptionGroupBy = (typeof subscriptionGroupBys)[number];

/**
 * How a subscription's runs share conversations. The first event for a key starts a
 * conversation that then follows the key under the subscription, and later events with the
 * same key continue it. `only`: never start one; an event whose key no conversation follows,
 * including one the agent follows from a chat, starts nothing.
 */
export const subscriptionGroupSchema = z
  .object({
    by: z.enum(subscriptionGroupBys),
    only: z.boolean().optional(),
  })
  .strict();
export type SubscriptionGroup = z.infer<typeof subscriptionGroupSchema>;

/** How long deliveries about one item are gathered into a single turn. */
export const subscriptionWindowSchema = z
  .object({
    ms: z.number().int().min(0).max(SUBSCRIPTION_WINDOW_MAX_MS),
    scope: z.literal('group').optional(),
  })
  .strict()
  .refine(({ ms, scope }) => scope !== 'group' || ms > 0);
export type SubscriptionWindow = z.infer<typeof subscriptionWindowSchema>;

export function supportsGroupWindow(by?: SubscriptionGroupBy): boolean {
  return by === 'single' || by === 'repository';
}

/**
 * What happens once a run has ended, in order. `reply` posts the run's answer back where the
 * event came from: a comment on the pull request or issue, or the answer in a Linear agent
 * session. A later `handoff` starts another subscription's agent with the answer
 * (`{ kind: 'handoff'; subscription: string }`); nothing else about the stored shape changes.
 */
export const subscriptionActionKinds = ['reply'] as const;
export type SubscriptionActionKind = (typeof subscriptionActionKinds)[number];

export const subscriptionActionSchema = z
  .object({ kind: z.enum(subscriptionActionKinds) })
  .strict();
export type SubscriptionAction = z.infer<typeof subscriptionActionSchema>;

/** At most one of each kind. */
export const subscriptionAfterSchema = z
  .array(subscriptionActionSchema)
  .max(subscriptionActionKinds.length)
  .refine((actions) => new Set(actions.map((action) => action.kind)).size === actions.length);

export const subscriptionCodeWorkspacesSchema = z.custom<CodeWorkspaceSelection[]>(
  (value) =>
    isCodeWorkspaceSelections(value) &&
    value.length > 0 &&
    value.length <= MAX_AGENT_CODE_ENVIRONMENT_CHOICES,
);

const projectId = z
  .string()
  .regex(/^[a-f0-9]{24}$/i)
  .transform((id) => id.toLowerCase());

export const subscriptionCreateSchema = z
  .object({
    connection: z.string().trim().min(1).max(SUBSCRIPTION_ID_MAX_LENGTH),
    agentId: z.string().trim().min(1).max(SUBSCRIPTION_ID_MAX_LENGTH),
    /** Whether each is a type the connection's provider sends is for the caller to check. */
    events: subscriptionEventsSchema,
    filters: subscriptionFiltersSchema.optional(),
    /** Conditions an event has to meet after the filters. Left out, every event that passes
     *  the filters starts a run. */
    when: subscriptionWhenSchema.optional(),
    target: z.enum(subscriptionTargets).default('new'),
    /**
     * Left out, the first grouping the connection's provider offers: see `SUBSCRIPTION_SHAPES`.
     * A server that offers none stores none.
     */
    group: subscriptionGroupSchema.optional(),
    /** Left out, nothing happens after a run beyond its conversation. */
    after: subscriptionAfterSchema.optional(),
    prompt: z.string().trim().min(1).max(SUBSCRIPTION_PROMPT_MAX_LENGTH),
    /** Left out, the deployment's rule is stored with the subscription. */
    actors: z.enum(subscriptionActors).optional(),
    /** Whether an event caused by a bot account may start a run. */
    bots: z.boolean().default(false),
    cap: subscriptionCapSchema.optional(),
    window: subscriptionWindowSchema.optional(),
    codeWorkspaces: subscriptionCodeWorkspacesSchema.optional(),
    chatProjectId: projectId.optional(),
    enabled: z.boolean().default(true),
    /** Whether the agent may follow a pull request from a conversation under this subscription. */
    watch: z.boolean().default(false),
    /**
     * The tools its runs may use, chosen from the offer for the agent. Left out, they use none
     * until the owner allows some. Not with `codeWorkspaces`, as for an edit.
     */
    authorization: scheduleAuthorizationSchema.optional(),
  })
  .strict();

/** Asks what the owner could allow a subscription of this agent, before it exists. */
export const subscriptionOfferRequestSchema = z
  .object({ agentId: subscriptionCreateSchema.shape.agentId })
  .strict();
export type SubscriptionCreate = z.infer<typeof subscriptionCreateSchema>;
/** What a client sends to create one: fields with a default may be left out. */
export type SubscriptionCreateInput = z.input<typeof subscriptionCreateSchema>;

/**
 * An edit keeps the agent. Only a removed connection can be replaced. `null`
 * clears a field that may be left out, and the deployment's value then applies.
 */
export const subscriptionUpdateSchema = partialWithoutDefaults(
  subscriptionCreateSchema.omit({ connection: true, agentId: true, authorization: true }),
)
  .extend({
    replacement: subscriptionCreateSchema.shape.connection.optional(),
    filters: subscriptionFiltersSchema.nullable().optional(),
    when: subscriptionWhenSchema.nullable().optional(),
    /** `null` clears it: every event then starts a conversation of its own. */
    group: subscriptionGroupSchema.nullable().optional(),
    /** `null` clears it: nothing happens after a run. */
    after: subscriptionAfterSchema.nullable().optional(),
    cap: subscriptionCapSchema.nullable().optional(),
    window: subscriptionWindowSchema.nullable().optional(),
    codeWorkspaces: subscriptionCodeWorkspacesSchema.nullable().optional(),
    chatProjectId: projectId.nullable().optional(),
    /** The revision the edit was made from. A newer one on the server refuses the edit. */
    expectedRevision: z.number().int().min(0).optional(),
    /** Renews the grant the subscription holds, in the same write as the edit. */
    authorization: renewRunGrantSchema.optional(),
  })
  /** The fence alone changes nothing, so it is not an edit. Nor is a field sent as undefined. */
  .refine((input) =>
    Object.entries(input).some(([key, value]) => key !== 'expectedRevision' && value !== undefined),
  );
export type SubscriptionUpdate = z.infer<typeof subscriptionUpdateSchema>;
export type SubscriptionUpdateInput = z.input<typeof subscriptionUpdateSchema>;

/** A standing instruction: when these events arrive on a connection, run this agent. */
/** Why the server turned a subscription off. `failures`: its runs failed too many times in a row. */
export const subscriptionSuspendReasons = ['failures'] as const;
export type SubscriptionSuspendReason = (typeof subscriptionSuspendReasons)[number];

/** The server turned the subscription off; its owner turning it back on clears this. */
export interface SubscriptionSuspension {
  reason: SubscriptionSuspendReason;
  /** When it was turned off, as an ISO date. */
  at: string;
  /** How many runs in a row had failed when it was turned off. */
  failures: number;
}

export interface Subscription {
  id: string;
  /** The user who created it. Its runs act as this user. */
  user: string;
  tenantId?: string;
  /** The connection whose deliveries it listens to. */
  connection: string;
  /** Derived for an owner listing, never accepted on write. */
  connectionRemoved?: boolean;
  agentId: string;
  events: string[];
  filters?: SubscriptionFilters;
  when?: SubscriptionWhen;
  target: SubscriptionTarget;
  /** Absent, as on every subscription stored before grouping: each event its own conversation. */
  group?: SubscriptionGroup;
  /** Absent, as on every subscription stored before it: nothing happens after a run. */
  after?: SubscriptionAction[];
  prompt: string;
  actors: SubscriptionActors;
  bots: boolean;
  cap?: SubscriptionCap;
  window?: SubscriptionWindow;
  /** The owner’s initial workspace choices; a chat’s existing decision takes precedence. */
  codeWorkspaces?: CodeWorkspaceSelection[];
  /** Files only the new chats this subscription starts, not its existing chats. */
  chatProjectId?: string;
  enabled: boolean;
  /** Whether the agent may follow a pull request from a conversation under this subscription. */
  watch: boolean;
  /**
   * Set on the one the `subscribe` tool made, with the person's approval, to follow items from
   * chats: at most one for a person, an agent and a connection. Absent on one a person made.
   */
  madeBy?: 'agent';
  /** Moves forward with every edit, so a run can tell it started under an older one. */
  revision: number;
  /** Present while the server holds it turned off. */
  suspended?: SubscriptionSuspension;
}

/**
 * The state of the grant each of the caller's subscriptions holds, by subscription id: what
 * reading each grant alone would say. A subscription whose grant could not be read is absent.
 */
export interface SubscriptionGrantStates {
  states: Record<string, RunGrantView['state']>;
  /** When each grant in force ends, in milliseconds. A server from before this sends none. */
  ends?: Record<string, number>;
  /** When each grant in `ends` was made, or last renewed, in milliseconds. */
  given?: Record<string, number>;
}

export interface SubscriptionsResponse {
  subscriptions: Subscription[];
  /** Whether manual runs are enabled on this deployment. */
  manualRuns?: boolean;
  /**
   * Whether this deployment can put a subscription's runs on record. While it cannot, no
   * delivery starts a run and none leaves a trace. Absent from a server that does not say.
   */
  recorded?: boolean;
  /**
   * The rules for who may start a run that this deployment can hold an event to. A
   * subscription stored with any other rule starts no run until the deployment can decide
   * it. Absent from a server that does not say: every rule is then taken as decided.
   */
  actors?: SubscriptionActors[];
  /**
   * Whether this deployment fills in `{{field}}` placeholders in a subscription's instructions
   * with the event's values (see `placeable`). Absent from a server that does not: it keeps
   * the braces as written, so an editor offers no placeholders.
   */
  placeholders?: boolean;
  /**
   * The most conditions one subscription may hold on this deployment. Absent from a server
   * that does not say.
   */
  rules?: number;
  /**
   * Whether this deployment posts a run's answer back where the event came from. Absent from a
   * server that does not: an editor offers no reply.
   */
  reply?: boolean;
}

/**
 * How posting a run's answer back went. `sending` while it is under way; `sent` once the
 * provider took it; `failed` with a code otherwise: `reply_forbidden` (the install may not
 * write there), `reply_missing` (the item is gone), `reply_limited`, `reply_unavailable` (the
 * provider could not be asked), `reply_empty` (the run left no answer), `run_failed` (the run
 * did not succeed, so there was nothing to post), or `reply_unconfigured`.
 */
export interface SubscriptionRunReply {
  status: 'sending' | 'sent' | 'failed';
  code?: string;
}

/** One run of a subscription as its owner is shown it: codes and times, never an error's text. */
export interface SubscriptionRun {
  /** The delivery that started it, or was refused. */
  key: string;
  status: ScheduleRunStatus;
  /** When the delivery fired, as an ISO time. */
  firedAt: string;
  /** A stable code for why it ended as it did, where one was kept. */
  reason?: string;
  /** Set when a person stopped it, in its chat or on the item it answers. */
  stopped?: true;
  /** A stable code for why it ran without tools its agent has, where it did. */
  withheld?: string;
  /** The conversation it ran in, when one was created. */
  conversationId?: string;
  /** How posting its answer back went, for a run whose subscription replies. */
  reply?: SubscriptionRunReply;
}

export interface SubscriptionRunsResponse {
  /** The latest first. */
  runs: SubscriptionRun[];
}

/**
 * What one event did for one subscription:
 * - `queued`: it was queued, to start a chat or to continue one; `run` says how that went.
 * - `duplicate`: the same event was already queued for this subscription, so nothing new was.
 * - `skipped`: the subscription's rules turned it away; `reason` says which.
 * - `failed`: it could not be queued; the provider is asked to deliver it again.
 * - `pending`: being queued right now.
 */
export type EventActivityOutcome = 'pending' | 'queued' | 'duplicate' | 'skipped' | 'failed';

/** Why the event router turned an event away from a subscription. */
export type EventSkipReason =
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

/**
 * Every code an activity entry's `reason` can hold: the router's, and those of an event that
 * could not be queued (`unavailable`), whose manual start was never confirmed
 * (`manual_unconfirmed`), or whose delivery was given up before any run (`gave_up`).
 */
export type EventActivityReason =
  | EventSkipReason
  | 'unavailable'
  | 'manual_unconfirmed'
  | 'gave_up';

/** One event as the subscription's owner is shown it. Never the event's text: only what names it. */
export interface EventActivity {
  /** Stable for one event and subscription. */
  id: string;
  type: string;
  /** When the event happened, as an ISO time, where the provider said. */
  occurredAt?: string;
  /** When it arrived here, as an ISO time. */
  receivedAt: string;
  /** What it is about as its provider spells it, such as `owner/repo#12` or `ENG-123`. */
  label?: string;
  /** The page of what it is about. */
  url?: string;
  /** Who caused it, as the provider shows them. */
  actor?: string;
  outcome: EventActivityOutcome;
  /** For a queued event: whether it starts a chat or continues one that follows its item. */
  mode?: 'start' | 'continue';
  /** For a skipped or failed event: a stable code for why. */
  reason?: string;
  /** For an event a condition turned away: the index of the rule it failed. */
  rule?: number;
  /** The run it started, once one is on record. */
  run?: Pick<
    SubscriptionRun,
    'status' | 'reason' | 'stopped' | 'withheld' | 'conversationId' | 'reply'
  >;
  /** In a list across subscriptions: the subscription the event was for. */
  subscription?: string;
  /** In a list across subscriptions: that subscription's agent. */
  agentId?: string;
}

export interface EventActivityPage {
  /** The latest first. */
  activity: EventActivity[];
  /** Where the next page starts, when there is one: pass it back, unchanged, as `before`. */
  next?: string;
}

/** A sample of one event type, run through a subscription's rules. */
export interface SubscriptionRunRequest {
  expectedRevision: number;
}

export const MANUAL_SUBSCRIPTION_EVENT = 'subscription.manual';

export type ManualSubscriptionRun =
  | {
      status:
        | 'pending'
        | 'unconfirmed'
        | 'skipped_balance'
        | 'skipped_cap'
        | 'skipped_overlap'
        | 'refused';
    }
  | { status: 'admitted'; conversationId: string };

export interface SubscriptionRunQueued {
  key: string;
}

export interface SubscriptionTestRequest {
  type: string;
}

export interface SubscriptionTestResult {
  /** The sample event, as the activity would name it. */
  sample: Pick<EventActivity, 'type' | 'label' | 'actor'>;
  /** Whether the subscription's rules let it start a run. */
  matched: boolean;
  /** Why not, as a stable code, when it did not. */
  reason?: string;
  /** The rule that turned it away, for a condition. */
  rule?: number;
  /**
   * Whether who caused it is still to be checked when a real event arrives: the sample names
   * nobody the provider can be asked about.
   */
  actorChecked: boolean;
  /** The instructions the agent would be sent, as written or with their fields filled in. */
  input: string;
  /**
   * Where it would run: a new chat, or, for a subscription that only adds to chats that already
   * follow it, such a chat alone; it then starts nothing where none follows.
   */
  target: 'new' | 'following';
}

/**
 * How many of a subscription's runs one read returns when it asks for no number. The most a
 * read may ask for is the deployment's: `endpoints.agents.events.runs.listed`.
 */
export const SUBSCRIPTION_RUNS_DEFAULT = 5;
