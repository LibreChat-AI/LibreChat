import {
  AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2,
  logger,
} from '@librechat/data-schemas';
import {
  whenFits,
  MANUAL_SUBSCRIPTION_EVENT,
  Permissions,
  isAgentEventType,
  refusedPlaceholders,
  SUBSCRIPTION_SHAPES,
  subscriptionShape,
  supportsGroupWindow,
  placeholders,
  canRunSubscriptionManually,
  subscriptionCreateSchema,
  subscriptionOfferRequestSchema,
  subscriptionUpdateSchema,
  SUBSCRIPTION_RUNS_DEFAULT,
  SUBSCRIPTION_RULES_DEFAULT,
} from 'librechat-data-provider';
import type {
  SubscriptionGrantStates,
  SubscriptionFilterKey,
  SubscriptionIdentity,
  SubscriptionFilters,
  SubscriptionActors,
  SubscriptionWindow,
  SubscriptionGroup,
  SubscriptionAction,
  SubscriptionWhen,
  ConnectionHookRefusal,
  ConnectionChoice,
  SubscriptionRun,
  ManualSubscriptionRun,
  EventActivity,
  Subscription,
  Connection,
} from 'librechat-data-provider';
import type {
  EventLogCursor,
  AgentTriggerDeliveryMethods,
  EventLogEntry,
  Subscriptions,
  Watches,
  Connections,
  TriggerRuns,
  EventLogs,
  IUser,
  AppConfig,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ProjectGrantDeps, ProjectsAccessDeps } from '~/projects/access';
import type { AgentTriggerService } from '~/agents/triggers/service';
import type { RunGrantHandlers } from '~/agents/authority/handlers';
import type { RunGrantService } from '~/agents/authority/service';
import type { AgentAccess } from '~/schedules/access';
import type { SubscriptionHost } from './subject';
import type { RunSettings } from './settings';
import type { ServerRequest } from '~/types';
import { createRunGrantHandlers } from '~/agents/authority/handlers';
import { canOpenProject, canUseProjects } from '~/projects/access';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { DEFAULT_MAX_PER_USER, RUN_DEFAULTS } from './settings';
import { RunGrantError } from '~/agents/authority/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { manualEnvelope } from './manual';
import { ACTOR_RULES } from './controls';
import { preview } from './preview';

/** The fallback when the deployment sets no rule for who may start a run. */
export const DEFAULT_SUBSCRIPTION_ACTORS: SubscriptionActors = 'write';

/**
 * What an owner's request about a subscription can fail with. `agent_unavailable`: the agent
 * is gone or the owner may not run it. `connection_not_found`: no connection of the caller's
 * tenant by that id. `subscription_placeholder`: the instructions place a text field, which
 * its author outside the deployment would then be writing (`refusedPlaceholders`).
 * `subscription_repositories`: a GitHub subscription is created without repositories, an update
 * drops its stored repository list, or a token connection names no hookable `owner/name` or
 * `owner/*` target. `subscription_hooks`:
 * the connection's token may not manage the webhooks of a repository or organization it names.
 * `connection_unavailable`: the connection's provider could not be asked; try again.
 * `subscription_only`: no chat can follow the connection's events, so a subscription limited to
 * chats that follow would never start. `subscription_follow_only`: an entry the agent made adds
 * only to the chats that follow, and stays that way.
 */
export type SubscriptionCode =
  | 'subscription_invalid'
  | 'subscription_placeholder'
  | 'subscription_only'
  | 'subscription_follow_only'
  | 'subscription_repositories'
  | 'subscription_private_access'
  | 'subscription_token_access'
  | 'subscription_hooks'
  | 'connection_unavailable'
  | 'subscription_not_found'
  | 'subscription_occupied'
  | 'subscription_conflict'
  | 'subscription_limit'
  | 'subscription_manual_disabled'
  | 'subscription_manual_ineligible'
  | 'subscription_grant_required'
  | 'subscription_grant_changed'
  | 'subscription_grant_limit'
  | 'project_unavailable'
  | 'project_selection_unavailable'
  | 'agent_unavailable'
  | 'connection_not_found'
  | 'subscription_unavailable';

const statuses: Record<SubscriptionCode, number> = {
  subscription_invalid: 400,
  subscription_placeholder: 400,
  subscription_only: 400,
  subscription_follow_only: 400,
  subscription_repositories: 400,
  subscription_private_access: 403,
  subscription_token_access: 403,
  subscription_hooks: 403,
  connection_unavailable: 503,
  subscription_not_found: 404,
  subscription_occupied: 409,
  subscription_conflict: 409,
  subscription_limit: 409,
  subscription_manual_disabled: 404,
  subscription_manual_ineligible: 409,
  subscription_grant_required: 403,
  subscription_grant_changed: 409,
  subscription_grant_limit: 400,
  project_unavailable: 404,
  project_selection_unavailable: 409,
  agent_unavailable: 403,
  connection_not_found: 404,
  subscription_unavailable: 500,
};

export interface SubscriptionHandlersDeps {
  subscriptions: Pick<
    Subscriptions,
    'createWithSlot' | 'get' | 'list' | 'watched' | 'update' | 'remove'
  >;
  /** Ends what the `subscribe` tool follows under a subscription that is removed. */
  watches?: Pick<Watches, 'end'>;
  /** The caller's tenant's connections; neither reads another tenant's. */
  connections: Pick<Connections, 'get' | 'list'>;
  /** The caller's access to an agent now. */
  access: (agentId: string, user: IUser) => Promise<AgentAccess>;
  projects?: ProjectsAccessDeps & ProjectGrantDeps;
  getAppConfig?: (options: { baseOnly: true }) => Promise<AppConfig | undefined>;
  /** Who may start a run, for a subscription created without saying. Absent: `write`. */
  actors?: (user: IUser) => SubscriptionActors;
  /** The service that holds subscriptions' grants, built on first use. */
  manual?: Pick<AgentTriggerService, 'enqueue'> & Pick<SubscriptionHost, 'checkManualGrant'>;
  receipts?: AgentTriggerDeliveryMethods['getManualSubscriptionReceipts'];
  /** Which queued events were given up with no run on record, such as after a long outage. */
  dead?: AgentTriggerDeliveryMethods['getDeadAgentTriggerDeliveryKeys'];
  grants: () => RunGrantService<SubscriptionIdentity>;
  /** The state of every grant one owner's subscriptions hold and when it ends, read together. */
  grantStates: SubscriptionHost['grantStates'];
  /**
   * The record of subscriptions' runs: an owner's latest, and whether a run can be put on
   * record here at all. Absent, no run is listed and the list says nothing of the record.
   */
  runs?: Pick<TriggerRuns, 'recent' | 'recorded'> & Partial<Pick<TriggerRuns, 'delivered'>>;
  /**
   * The log of what each event did for each subscription. Absent, a subscription's activity
   * reads as empty.
   */
  log?: Pick<EventLogs, 'list'> & Partial<Pick<EventLogs, 'forget'>>;
  /**
   * The deployment's bounds on a subscription's runs, as its configuration now sets them:
   * the most runs one request may ask for, and the most conditions one subscription may hold.
   * Absent, or without `rules`, the defaults every deployment starts with.
   */
  bounds?: () => Promise<
    Pick<RunSettings, 'listed'> &
      Partial<Pick<RunSettings, 'rules' | 'activity'>> & { manualRuns?: boolean }
  >;
  /**
   * Whether the user may use a connection: it is shared with them. A connection they may not
   * use is never listed for them and reads as missing when they pick it, so its existence is
   * not given away. Absent, every connection of the tenant is usable, as before sharing.
   */
  usable?: (connection: Connection, user: IUser) => Promise<boolean>;
  /** Fresh view permission for activity. The execution allowance may still be cached. */
  visible: (resourceIds: string[], user: IUser) => Promise<ReadonlySet<string>>;
  /**
   * Connections that are someone's own token, whose webhooks the deployment makes for their
   * subscriptions. Absent, a subscription on one is saved with no check and no webhook is made
   * until the next reconcile pass.
   */
  tokens?: TokenUpkeep;
}

/** What saving a subscription on a token connection asks of its webhooks. */
export interface TokenUpkeep {
  /**
   * Whether webhooks for these filters can be made with the connection's token: `ok`, no
   * repository to make one on (`repositories`), no such token connection held (`connection`),
   * GitHub could not be asked (`unavailable`), or not allowed, naming where and what the token
   * lacks there where GitHub said (`forbidden`).
   */
  check: (
    connection: Connection,
    filters: Subscription['filters'] | null | undefined,
    writers?: boolean,
  ) => Promise<
    | 'ok'
    | 'private_access'
    | 'repositories'
    | 'connection'
    | 'unavailable'
    | { code: 'forbidden'; detail: ConnectionHookRefusal }
  >;
  /**
   * Records that a connection's webhooks must be brought in line again, and wakes the job that
   * does it. Awaited: a save whose change could not be recorded fails rather than reporting
   * success with webhooks left stale.
   */
  changed: (connection: string) => Promise<void>;
}

export interface SubscriptionHandlers {
  list: (req: ServerRequest, res: Response) => Promise<void>;
  create: (req: ServerRequest, res: Response) => Promise<void>;
  update: (req: ServerRequest, res: Response) => Promise<void>;
  remove: (req: ServerRequest, res: Response) => Promise<void>;
  /** The latest runs of the caller's subscription in the request's path, the latest first. */
  run: (req: ServerRequest, res: Response) => Promise<void>;
  runs: (req: ServerRequest, res: Response) => Promise<void>;
  receipt: (req: ServerRequest, res: Response) => Promise<void>;
  connections: (req: ServerRequest, res: Response) => Promise<void>;
  /** What the caller's subscription's latest events did, the latest first. */
  activity: (req: ServerRequest, res: Response) => Promise<void>;
  /** What the latest events did across every subscription the caller owns, the latest first. */
  feed: (req: ServerRequest, res: Response) => Promise<void>;
  /**
   * What the latest events did across every subscription of the caller's tenant partition. Only
   * whoever manages events there is routed to it.
   */
  tenantFeed: (req: ServerRequest, res: Response) => Promise<void>;
  /** A sample of one event type run through the caller's subscription's rules; runs nothing. */
  test: (req: ServerRequest, res: Response) => Promise<void>;
  /** What the caller could allow a subscription of an agent, asked before it exists. */
  offer: (req: ServerRequest, res: Response) => Promise<void>;
  /** The grant of the caller's subscription in the request's path: read, confirm, revoke. */
  grant: Pick<RunGrantHandlers, 'get' | 'confirm' | 'revoke'>;
  /** The state of the grant each of the caller's subscriptions holds, in one request. */
  grants: (req: ServerRequest, res: Response) => Promise<void>;
}

class Refusal extends Error {
  constructor(
    readonly code: SubscriptionCode,
    /** Sent with the code for `subscription_hooks`: names only, never a provider's text. */
    readonly detail?: ConnectionHookRefusal,
  ) {
    super(code);
  }
}

/** Whose grant a request about a subscription is for. */
function identityOf(
  subscription: Pick<Subscription, 'id' | 'agentId'>,
  user: Pick<IUser, 'id' | 'tenantId'>,
): SubscriptionIdentity {
  return {
    subscriptionId: subscription.id,
    ownerId: user.id,
    tenantId: user.tenantId ?? null,
    agentId: subscription.agentId,
    invocationMode: 'delegated',
  };
}

/** A grant the grant service refused, as the owner's save is refused for it. */
function refused(error: unknown): never {
  if (!(error instanceof RunGrantError)) throw error;
  if (error.code === 'consent_forbidden') throw new Refusal('agent_unavailable');
  if (error.code === 'consent_limit') throw new Refusal('subscription_grant_limit');
  throw new Refusal('subscription_grant_changed');
}

/** The id a subscription goes by in its offer before it has one of its own. */
const DRAFT = 'draft';

/** A run's reason is shown only as a stable code: a row never hands an error's text on. */
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * How many runs a read asks for, inside the most the deployment lets one request ask for. A
 * read that names no number gets the default page, held to that most; one that names a
 * number outside the bound is refused, not cut down, so a caller is never handed fewer rows
 * than it believes it asked for.
 */
function count(limit: unknown, most: number): number {
  if (limit === undefined) return Math.min(SUBSCRIPTION_RUNS_DEFAULT, most);
  const asked = typeof limit === 'string' && /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
  if (asked < 1 || asked > most) throw new Refusal('subscription_invalid');
  return asked;
}

/** One run as its owner is shown it, or nothing for a row that names no delivery or time. */
function shown(
  run: Awaited<ReturnType<TriggerRuns['recent']>>[number],
  receipt?: ManualSubscriptionRun,
): SubscriptionRun[] {
  const key = run.delivery?.key;
  if (!key || run.firedAt == null) return [];
  const manual = run.manualAdmitted != null;
  if (run.manualAdmitted === false && run.status === 'started') return [];
  const conversationId = manual
    ? receipt?.status === 'admitted' && receipt.conversationId
    : run.conversationId;
  return [
    {
      key,
      status: run.status,
      firedAt: new Date(run.firedAt).toISOString(),
      ...(run.error != null && CODE.test(run.error) && { reason: run.error }),
      ...(run.stopped && { stopped: run.stopped }),
      ...(run.withheld != null && { withheld: run.withheld }),
      ...(conversationId && { conversationId }),
      ...(run.reply != null && {
        reply: {
          status: run.reply.state,
          ...(run.reply.code != null && CODE.test(run.reply.code) && { code: run.reply.code }),
        },
      }),
    },
  ];
}

type DeliveredRun = Awaited<ReturnType<TriggerRuns['delivered']>>[number]['run'];

/**
 * One log entry as its reader is shown it, with the run it started where one is on record. A
 * list across subscriptions also names the subscription and its agent.
 */
function activityOf(
  entry: EventLogEntry,
  run?: DeliveredRun,
  across = false,
  receipt?: ManualSubscriptionRun,
  ownChat = true,
  dead = false,
): EventActivity {
  // A reserved row is not evidence of admission. A failed receipt can still have a run
  // that settled after an ambiguous handoff; preserve that outcome but not a provisional link.
  const manual = entry.type === MANUAL_SUBSCRIPTION_EVENT;
  if (manual && receipt?.status !== 'admitted' && run?.status === 'started') run = undefined;
  const unconfirmed = manual && receipt?.status === 'unconfirmed' && run == null;
  const abandoned = dead && run == null && entry.outcome === 'queued';
  return {
    ...(across && { subscription: entry.subscription, agentId: entry.agentId }),
    id: entry.key,
    type: entry.type,
    ...(entry.occurredAt != null && { occurredAt: new Date(entry.occurredAt).toISOString() }),
    receivedAt: new Date(entry.at).toISOString(),
    ...(entry.label != null && { label: entry.label }),
    ...(entry.url != null && { url: entry.url }),
    ...(entry.actor != null && { actor: entry.actor }),
    outcome: unconfirmed || abandoned ? 'failed' : entry.outcome,
    ...(abandoned && { reason: 'gave_up' }),
    ...(unconfirmed && { reason: 'manual_unconfirmed' }),
    ...(entry.mode != null && { mode: entry.mode }),
    ...(entry.reason != null && CODE.test(entry.reason) && { reason: entry.reason }),
    ...(entry.rule != null && { rule: entry.rule }),
    ...(run != null && {
      run: {
        status: run.status,
        ...(run.error != null && CODE.test(run.error) && { reason: run.error }),
        ...(run.stopped && { stopped: run.stopped }),
        ...(run.withheld != null && { withheld: run.withheld }),
        ...(manual
          ? ownChat && receipt?.status === 'admitted' && { conversationId: receipt.conversationId }
          : run.conversationId && { conversationId: run.conversationId }),
        // How posting its answer back went: the run's after-the-run step, shown with it.
        ...(run.reply != null && {
          reply: {
            status: run.reply.state,
            ...(run.reply.code != null && CODE.test(run.reply.code) && { code: run.reply.code }),
          },
        }),
      },
    }),
  };
}

/** Where the next page starts: the last entry's time and key, as one opaque string. */
function cursorOf(entry: EventLogEntry): string {
  return `${new Date(entry.at).toISOString()}~${entry.key}`;
}

/** Where a page of activity starts, read back from `cursorOf`, or nothing for the latest. */
function startOf(before: unknown): EventLogCursor | undefined {
  if (before === undefined) return undefined;
  const [time, key, extra] = typeof before === 'string' ? before.split('~') : [];
  const at = time != null && time.length <= 40 ? new Date(time) : null;
  if (at == null || Number.isNaN(at.getTime()) || key == null || extra != null || !KEY.test(key))
    throw new Refusal('subscription_invalid');
  return { at, key };
}

/** A log entry's key as the log writes one. */
const KEY = /^evl_[A-Za-z0-9_-]{1,64}$/;

/** Event types a connection's provider sends, and only those the catalog lists. */
function events(types: readonly string[], connection: Connection): void {
  const prefix = `${connection.provider}.`;
  if (!types.every((type) => isAgentEventType(type) && type.startsWith(prefix)))
    throw new Refusal('subscription_invalid');
}

/** The settings whose meaning depends on the connection's provider, as a request sets them. */
interface Shaped {
  filters?: SubscriptionFilters | null;
  actors?: SubscriptionActors;
  bots?: boolean;
  window?: SubscriptionWindow | null;
  watch?: boolean;
  prompt?: string;
  when?: SubscriptionWhen | null;
  group?: SubscriptionGroup | null;
  after?: SubscriptionAction[] | null;
}

/**
 * What a subscription may set depends on what its connection's provider sends, as its shape
 * says: a filter dimension its events do not carry, an actor rule it does not accept, or bots,
 * a window or following where its events have no account, burst or item, or a grouping by a
 * key its events do not name, is refused, not stored. A webhook source's subscription
 * therefore narrows on the sender's types alone, follows and gathers nothing, puts each event
 * or all of them in one conversation, and lets anyone in: holding the source's secret is the
 * trust.
 *
 * Instructions that place one of the provider's text fields are refused too: whoever wrote
 * that text outside the deployment would then be writing the agent's instructions.
 */
function fits(shaped: Shaped, connection: Connection): void {
  const shape = subscriptionShape(connection);
  const set = Object.keys(shaped.filters ?? {}) as SubscriptionFilterKey[];
  if (
    set.some((key) => !shape.filters.includes(key)) ||
    (shaped.actors != null && !shape.actors.includes(shaped.actors)) ||
    (shaped.bots === true && !shape.bots) ||
    (shaped.window != null && !shape.window) ||
    (shaped.watch === true && !shape.watch) ||
    (shaped.when != null && shape.conditions !== true) ||
    (shaped.group != null && !(shape.groups ?? []).includes(shaped.group.by)) ||
    (shaped.after?.some((action) => action.kind === 'reply') === true && shape.reply !== true)
  ) {
    throw new Refusal('subscription_invalid');
  }
  if (shaped.prompt != null && refusedPlaceholders(shaped.prompt, connection.provider).length > 0)
    throw new Refusal('subscription_placeholder');
}

/**
 * A subscription limited to chats that already follow is taken only where a chat can follow.
 * One saved so before this was checked keeps the setting, and can still be edited.
 */
function fitsOnly(group: Shaped['group'], connection: Connection, current?: Subscription): void {
  if (group?.only !== true || current?.group?.only === true) return;
  if (!subscriptionShape(connection).watch) throw new Refusal('subscription_only');
}

/** Validates the effective settings, including fields a partial edit left untouched. */
function fitsWindow({ window, group, after }: Shaped, connection: Connection): void {
  if (window?.scope !== 'group') return;
  if (
    subscriptionShape(connection).groupWindow !== true ||
    !supportsGroupWindow(group?.by) ||
    after?.some((action) => action.kind === 'reply') === true
  ) {
    throw new Refusal('subscription_invalid');
  }
}

/**
 * Conditions a subscription may hold: at most the deployment's number of rules, each on a field
 * at least one of the events it listens for carries. A rule on a field some of its events do
 * not carry is kept, and applied only to the events that carry it.
 */
function conditions(when: SubscriptionWhen, types: readonly string[], limit: number): void {
  if (!whenFits(when, types, limit)) throw new Refusal('subscription_invalid');
}

/**
 * The rule a subscription created without one starts on: the deployment's, where the
 * provider accepts it, or else the first rule the provider accepts.
 */
function preferred(connection: Connection, fallback: SubscriptionActors): SubscriptionActors {
  const { actors } = SUBSCRIPTION_SHAPES[connection.provider];
  return actors.includes(fallback) ? fallback : (actors[0] ?? fallback);
}

/**
 * How a subscription created without saying groups its runs: the provider's first grouping,
 * which for a provider whose events name an item is one conversation per item.
 */
function grouping(connection: Connection): SubscriptionGroup | undefined {
  const by = SUBSCRIPTION_SHAPES[connection.provider].groups?.[0];
  return by == null ? undefined : { by };
}

/** Whether a filters object names at least one repository. */
const hasRepositories = (filters?: SubscriptionFilters | null): boolean =>
  (filters?.repositories?.length ?? 0) > 0;

/**
 * Whether an edit changes anything whose meaning depends on the connection's provider:
 * instructions only when they place a field, since which fields are text is the provider's.
 */
const shapes = (patch: Shaped & { events?: unknown }): boolean =>
  ['events', 'filters', 'actors', 'bots', 'window', 'watch', 'when', 'group', 'after'].some(
    (key) => patch[key as keyof typeof patch] !== undefined,
  ) ||
  (patch.prompt != null && placeholders(patch.prompt).length > 0);

/**
 * The REST surface an owner manages their event subscriptions through. Every subscription it
 * reads or writes is the caller's own, in the caller's tenant; anyone else's answers as if it
 * did not exist.
 */
export function createSubscriptionHandlers(deps: SubscriptionHandlersDeps): SubscriptionHandlers {
  const eventConfig = async () =>
    (await deps.getAppConfig?.({ baseOnly: true }))?.endpoints?.agents?.events;

  const projectSelectionEnabled = async (config?: ReturnType<typeof eventConfig>) =>
    deps.projects != null && (await (config ?? eventConfig()))?.projectSelection === true;

  async function checkProject(
    user: IUser,
    id: string,
    selecting: boolean,
    config?: ReturnType<typeof eventConfig>,
  ): Promise<void> {
    if (selecting && !(await projectSelectionEnabled(config)))
      throw new Refusal('project_selection_unavailable');
    const projects = deps.projects;
    if (projects == null) throw new Refusal('project_unavailable');
    const [allowed, open] = await Promise.all([
      canUseProjects(user, Permissions.USE, projects),
      canOpenProject(user, id, projects),
    ]);
    if (!allowed || !open) throw new Refusal('project_unavailable');
  }

  /** The caller's subscription by id in their tenant, or `null`. */
  const mine = async (req: ServerRequest): Promise<Subscription | null> => {
    const user = req.user;
    const { id } = req.params as { id?: string };
    if (!user?.id || !id) return null;
    const subscription = await deps.subscriptions.get(id, user.id);
    if (!subscription || (subscription.tenantId ?? null) !== (user.tenantId ?? null)) return null;
    return subscription;
  };

  const usable = (found: Connection, user: IUser): Promise<boolean> =>
    deps.usable ? deps.usable(found, user) : Promise.resolve(true);

  const connection = async (id: string, user: IUser): Promise<Connection> => {
    const found = await deps.connections.get(id);
    if (!found || found.removing || !(await usable(found, user)))
      throw new Refusal('connection_not_found');
    return found;
  };

  /** Refuses filters a token connection could make no webhook for, before anything is saved. */
  const hookable = async (
    target: Connection,
    filters: Subscription['filters'] | null | undefined,
    actors: SubscriptionActors,
  ): Promise<void> => {
    if (target.kind !== 'github_token' || deps.tokens == null) return;
    const answer =
      actors === 'write'
        ? await deps.tokens.check(target, filters)
        : await deps.tokens.check(target, filters, false);
    if (answer === 'private_access') {
      throw new Refusal(
        target.integration == null ? 'subscription_token_access' : 'subscription_private_access',
      );
    }
    if (answer === 'repositories') throw new Refusal('subscription_repositories');
    if (answer === 'connection') throw new Refusal('connection_not_found');
    if (answer === 'unavailable') throw new Refusal('connection_unavailable');
    if (answer !== 'ok') throw new Refusal('subscription_hooks', answer.detail);
  };

  /** The most conditions one subscription may hold, as the deployment now sets it. */
  const rules = async (): Promise<number> =>
    (await deps.bounds?.())?.rules ?? SUBSCRIPTION_RULES_DEFAULT;

  const agent = async (agentId: string, user: IUser): Promise<void> => {
    if ((await deps.access(agentId, user)) !== 'ok') throw new Refusal('agent_unavailable');
  };

  let built: RunGrantHandlers | undefined;
  /** The grant handlers, over the service the caller builds when a grant is first asked for. */
  const grants = (): RunGrantHandlers =>
    (built ??= createRunGrantHandlers<SubscriptionIdentity>({
      service: deps.grants(),
      resolveIdentity: async (req) => {
        const subscription = await mine(req);
        if (!subscription || !req.user) return null;
        return identityOf(subscription, req.user);
      },
      resolveDraft: async (req) => {
        const parsed = subscriptionOfferRequestSchema.safeParse(req.body);
        if (!req.user || !parsed.success) return null;
        return identityOf({ id: DRAFT, agentId: parsed.data.agentId }, req.user);
      },
    }));

  const handler =
    (operation: (req: ServerRequest & { user: IUser }, res: Response) => Promise<void>) =>
    async (req: ServerRequest, res: Response): Promise<void> => {
      try {
        if (!req.user?.id) throw new Refusal('subscription_not_found');
        await operation(req as ServerRequest & { user: IUser }, res);
      } catch (error) {
        const code = error instanceof Refusal ? error.code : 'subscription_unavailable';
        if (!(error instanceof Refusal))
          logger.error('[events] Subscription request failed', getSafeErrorMetadata(error));
        const detail = error instanceof Refusal ? error.detail : undefined;
        res.status(statuses[code]).json({ code, ...(detail != null && { detail }) });
      }
    };

  const visibleConnections = async (
    connections: readonly Connection[],
    user: IUser,
  ): Promise<string[]> => {
    const visible = await deps.visible(
      connections.flatMap(({ resourceId }) => (resourceId ? [resourceId] : [])),
      user,
    );
    return connections
      .filter(({ resourceId }) => resourceId && visible.has(resourceId))
      .map(({ id }) => id);
  };

  const readReceipts = async (page: EventLogEntry[], user: IUser, owner?: string) => {
    const keys = page.flatMap(({ type, delivery }) =>
      type === MANUAL_SUBSCRIPTION_EVENT && delivery != null ? [delivery] : [],
    );
    const rows =
      keys.length > 0
        ? await deps.receipts?.(keys, { tenantId: user.tenantId ?? null, owner })
        : [];
    return new Map(rows?.map(({ key, receipt }) => [key, receipt] as const));
  };

  /** The deliveries of queued entries with no run that were given up: none will come for them. */
  const givenUp = async (
    entries: readonly EventLogEntry[],
    runOf: (entry: EventLogEntry) => DeliveredRun | undefined,
  ): Promise<ReadonlySet<string>> => {
    const keys = entries.flatMap((entry) =>
      entry.outcome === 'queued' && entry.delivery != null && runOf(entry) == null
        ? [entry.delivery]
        : [],
    );
    return new Set(keys.length === 0 ? [] : await deps.dead?.(keys));
  };

  /**
   * A page of log entries across subscriptions, each with the run it started. A run is kept
   * under its subscription and owner, so runs are read once per pair on the page, in parallel.
   */
  const across = async (
    req: ServerRequest & { user: IUser },
    res: Response,
    scope: { owner: string } | { tenant: true },
  ): Promise<void> => {
    const before = startOf((req.query as { before?: unknown }).before);
    const [bounds, connections] = await Promise.all([
      deps.bounds?.(),
      'owner' in scope && deps.log
        ? deps.connections.list().then((listed) => visibleConnections(listed, req.user))
        : undefined,
    ]);
    const size = bounds?.activity ?? RUN_DEFAULTS.activity;
    const entries =
      (await deps.log?.list(scope, {
        ...(before != null && { before }),
        ...(connections != null && { connections }),
        limit: size + 1,
      })) ?? [];
    const page = entries.slice(0, size);
    const pairs = new Map<string, { subscription: string; owner: string; keys: string[] }>();
    for (const entry of page) {
      if (entry.delivery == null) continue;
      const pair = `${entry.subscription}\u0000${entry.user}`;
      const found = pairs.get(pair) ?? {
        subscription: entry.subscription,
        owner: entry.user,
        keys: [],
      };
      found.keys.push(entry.delivery);
      pairs.set(pair, found);
    }
    const tenantId = req.user.tenantId ?? null;
    const read = Promise.all(
      [...pairs.entries()].map(async ([pair, { subscription, owner, keys }]) => {
        const runs =
          (await deps.runs?.delivered?.(
            { subject: { kind: 'subscription', id: subscription }, owner, tenantId },
            keys,
          )) ?? [];
        return runs.map(({ key, run }) => [`${pair}\u0000${key}`, run] as const);
      }),
    );
    const [runs, receipts] = await Promise.all([
      read,
      readReceipts(page, req.user, 'owner' in scope ? scope.owner : undefined),
    ]);
    const byKey = new Map(runs.flat());
    const runOf = (entry: EventLogEntry) =>
      entry.delivery != null
        ? byKey.get(`${entry.subscription}\u0000${entry.user}\u0000${entry.delivery}`)
        : undefined;
    const lost = await givenUp(page, runOf);
    const next = entries.length > size ? page[page.length - 1] : undefined;
    res.json({
      activity: page.map((entry) =>
        activityOf(
          entry,
          runOf(entry),
          true,
          entry.delivery != null ? receipts.get(entry.delivery) : undefined,
          entry.user === req.user.id,
          entry.delivery != null && lost.has(entry.delivery),
        ),
      ),
      ...(next != null && { next: cursorOf(next) }),
    });
  };

  return {
    list: handler(async (req, res) => {
      const { agentId } = req.query as { agentId?: unknown };
      if (agentId !== undefined && (typeof agentId !== 'string' || agentId === ''))
        throw new Refusal('subscription_invalid');
      const tenantId = req.user.tenantId ?? null;
      // Whether a run can be put on record is the deployment's, not a subscription's: it is
      // read beside the list, and once it holds it is remembered and costs nothing. So are
      // the actor rules an event can be held to, which the list says for the same reason.
      const [listed, recorded, bounds] = await Promise.all([
        deps.subscriptions.list(req.user.id, agentId, true),
        deps.runs?.recorded(),
        deps.bounds?.(),
      ]);
      const subscriptions = listed.filter(
        (subscription) => (subscription.tenantId ?? null) === tenantId,
      );
      res.json({
        subscriptions,
        ...(recorded != null && { recorded }),
        actors: [...ACTOR_RULES],
        placeholders: true,
        rules: bounds?.rules ?? SUBSCRIPTION_RULES_DEFAULT,
        reply: true,
        ...(deps.manual && bounds?.manualRuns === true && { manualRuns: true }),
      });
    }),

    run: handler(async (req, res) => {
      const manual = deps.manual;
      if (!manual) throw new Refusal('subscription_manual_disabled');
      const body: unknown = req.body;
      if (
        body == null ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !('expectedRevision' in body) ||
        typeof body.expectedRevision !== 'number' ||
        !Number.isSafeInteger(body.expectedRevision) ||
        body.expectedRevision < 0
      )
        throw new Refusal('subscription_invalid');
      const [current, config] = await Promise.all([mine(req), eventConfig()]);
      if (config?.enabled !== true || config.manualRuns !== true)
        throw new Refusal('subscription_manual_disabled');
      if (!current || current.user !== req.user.id) throw new Refusal('subscription_not_found');
      if (current.revision !== body.expectedRevision) throw new Refusal('subscription_conflict');
      if (!canRunSubscriptionManually(current)) throw new Refusal('subscription_manual_ineligible');
      const [access, hasGrant] = await Promise.all([
        deps.access(current.agentId, req.user),
        manual.checkManualGrant(current).then(
          () => true,
          (error: unknown) => {
            if (error instanceof RunGrantPolicyError) return false;
            throw error;
          },
        ),
      ]);
      if (access !== 'ok') throw new Refusal('agent_unavailable');
      if (!hasGrant) throw new Refusal('subscription_grant_required');
      const { deliveryKey } = await manual.enqueue(manualEnvelope(current), {
        requiredWorkerCapability: AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2,
      });
      res.status(202).json({ key: deliveryKey });
    }),

    receipt: handler(async (req, res) => {
      const { key } = req.params as { key?: string };
      if (key == null || !/^trigger_[a-f0-9]{64}$/.test(key))
        throw new Refusal('subscription_not_found');
      const current = await mine(req);
      if (!current) throw new Refusal('subscription_not_found');
      const [row] =
        (await deps.receipts?.([key], {
          tenantId: req.user.tenantId ?? null,
          owner: req.user.id,
          subscription: current.id,
        })) ?? [];
      if (!row) throw new Refusal('subscription_not_found');
      res.set('Cache-Control', 'no-store').json(row.receipt);
    }),

    runs: handler(async (req, res) => {
      const { listed } = (await deps.bounds?.()) ?? RUN_DEFAULTS;
      const limit = count((req.query as { limit?: unknown }).limit, listed);
      const current = await mine(req);
      if (!current) throw new Refusal('subscription_not_found');
      const runs = await deps.runs?.recent(
        {
          subject: { kind: 'subscription', id: current.id },
          owner: req.user.id,
          tenantId: req.user.tenantId ?? null,
        },
        limit,
      );
      const keys = runs?.flatMap((run) =>
        run.manualAdmitted === true && run.delivery.key != null ? [run.delivery.key] : [],
      );
      const receipts = keys?.length
        ? await deps.receipts?.(keys, {
            tenantId: req.user.tenantId ?? null,
            owner: req.user.id,
            subscription: current.id,
          })
        : undefined;
      const byKey = new Map(receipts?.map(({ key, receipt }) => [key, receipt]));
      res.json({
        runs: (runs ?? []).flatMap((run) => shown(run, byKey.get(run.delivery.key ?? ''))),
      });
    }),

    create: handler(async (req, res) => {
      const parsed = subscriptionCreateSchema.safeParse(req.body);
      if (!parsed.success) throw new Refusal('subscription_invalid');
      const { authorization, ...input } = parsed.data;
      // New workspaces are for the owner to allow where they can see them named.
      if (authorization && input.codeWorkspaces !== undefined)
        throw new Refusal('subscription_invalid');
      const config = eventConfig();
      const [target, settings] = await Promise.all([
        connection(input.connection, req.user),
        config,
        agent(input.agentId, req.user),
        input.chatProjectId != null && checkProject(req.user, input.chatProjectId, true, config),
      ]);
      events(input.events, target);
      fits(input, target);
      fitsOnly(input.group, target);
      if (input.when != null) conditions(input.when, input.events, await rules());
      if (target.provider === 'github' && !hasRepositories(input.filters)) {
        throw new Refusal('subscription_repositories');
      }
      const actors =
        input.actors ?? preferred(target, deps.actors?.(req.user) ?? DEFAULT_SUBSCRIPTION_ACTORS);
      await hookable(target, input.filters, actors);
      const group = input.group ?? grouping(target);
      fitsWindow({ ...input, group }, target);
      const max = settings?.maxPerUser ?? DEFAULT_MAX_PER_USER;
      // Last, so nothing is allowed for a subscription that is refused.
      const grant =
        authorization &&
        (await deps
          .grants()
          .grant(identityOf({ id: DRAFT, agentId: input.agentId }, req.user), authorization)
          .catch(refused));
      const subscription = await deps.subscriptions.createWithSlot(
        req.user.id,
        { ...input, actors, ...(group != null && { group }) },
        max,
        grant,
      );
      if (subscription === 'limit') throw new Refusal('subscription_limit');
      if (target.kind === 'github_token') await deps.tokens?.changed(target.id);
      res.status(201).json(subscription);
    }),

    update: handler(async (req, res) => {
      const parsed = subscriptionUpdateSchema.safeParse(req.body);
      if (!parsed.success) throw new Refusal('subscription_invalid');
      const current = await mine(req);
      if (!current) throw new Refusal('subscription_not_found');
      const { expectedRevision, authorization, ...patch } = parsed.data;
      // New workspaces are for the owner to allow where they can see them named.
      if (authorization && patch.codeWorkspaces !== undefined)
        throw new Refusal('subscription_invalid');
      if (expectedRevision !== undefined && expectedRevision !== current.revision)
        throw new Refusal('subscription_conflict');
      // Whatever else an edit says, the agent's own entry must not come to start chats.
      if (
        current.madeBy === 'agent' &&
        current.group?.only === true &&
        patch.group !== undefined &&
        patch.group?.only !== true
      ) {
        throw new Refusal('subscription_follow_only');
      }
      const projectEdit = patch.chatProjectId !== undefined;
      const project = projectEdit ? patch.chatProjectId : current.chatProjectId;
      // Read only for an edit whose meaning depends on the provider.
      // Turning it off needs no access to the agent or its connection: an owner who lost
      // either can still stop it.
      const stopping =
        patch.enabled === false && Object.keys(patch).every((key) => key === 'enabled');
      const ruleEdit =
        patch.events !== undefined || patch.when !== undefined || patch.filters !== undefined;
      const windowEdit =
        patch.window !== undefined || patch.group !== undefined || patch.after !== undefined;
      if (shapes(patch) || !stopping) {
        const target = await connection(patch.replacement ?? current.connection, req.user);
        if (patch.replacement != null) {
          const prior = await deps.connections.get(current.connection);
          if (
            expectedRevision == null ||
            (prior != null && !prior.removing) ||
            target.kind !== 'github_token' ||
            target.status !== 'active' ||
            !current.events.every((event) => event.startsWith('github.'))
          )
            throw new Refusal('subscription_invalid');
          const effective = { ...current, ...patch };
          events(effective.events, target);
          fits(effective, target);
          fitsWindow(effective, target);
          fitsOnly(effective.group, target);
        }
        if (patch.events) events(patch.events, target);
        fits(patch, target);
        fitsOnly(patch.group, target, current);
        if (windowEdit) fitsWindow({ ...current, ...patch }, target);
        // The conditions are held to the events they will apply to: an edit of either is
        // checked against the other as it will stand.
        const when = patch.when === undefined ? current.when : patch.when;
        if (when != null && (patch.when !== undefined || patch.events != null)) {
          conditions(when, patch.events ?? current.events, await rules());
        }
        // Where its webhooks go is held to the filters as they will stand.
        if (
          patch.replacement != null ||
          patch.actors === 'write' ||
          patch.filters !== undefined ||
          patch.events != null ||
          patch.enabled === true
        ) {
          const filters = patch.filters === undefined ? current.filters : patch.filters;
          const actors = patch.actors ?? current.actors;
          const following = current.madeBy === 'agent' && current.group?.only === true;
          if (
            target.provider === 'github' &&
            !following &&
            patch.filters !== undefined &&
            hasRepositories(current.filters) &&
            !hasRepositories(filters)
          ) {
            throw new Refusal('subscription_repositories');
          }
          if (target.kind === 'github_token' && (patch.replacement != null || following)) {
            // Live watches can still point at repositories removed from the current filters.
            const labels = await deps.subscriptions.watched(current.id, req.user.id);
            const repositories = [
              ...(filters?.repositories ?? []),
              ...labels.map((label) => label.split('#')[0]),
            ];
            // A chat can resume following after its last watch expired. It needs no hook yet.
            if (!following || repositories.length > 0) {
              await hookable(target, { ...filters, repositories }, actors);
            }
          } else {
            await hookable(target, filters, actors);
          }
        }
      }
      if (!stopping) {
        await Promise.all([
          agent(current.agentId, req.user),
          project != null &&
            (projectEdit || patch.enabled === true) &&
            checkProject(req.user, project, project !== current.chatProjectId),
        ]);
      }
      // Last, so nothing is renewed for an edit that is refused. Who it is for comes from the
      // stored subscription and the signed-in owner, never from the request.
      const renewal =
        authorization &&
        (await deps
          .grants()
          .extend(identityOf(current, req.user), authorization, current.revision + 1)
          .catch(refused));
      const projectCheck = projectEdit || (patch.enabled === true && project != null);
      const written = await deps.subscriptions.update(
        current.id,
        req.user.id,
        patch,
        // An edit checked against other stored fields must commit against that same revision.
        expectedRevision ??
          (renewal || ruleEdit || windowEdit || projectCheck ? current.revision : undefined),
        renewal,
        current.connection,
      );
      if (!written.ok && written.error.code === 'occupied')
        throw new Refusal('subscription_occupied');
      if (!written.ok)
        throw new Refusal(
          written.error.code === 'conflict' ? 'subscription_conflict' : 'subscription_not_found',
        );
      await deps.tokens?.changed(written.value.connection);
      res.json(written.value);
    }),

    remove: handler(async (req, res) => {
      const current = await mine(req);
      if (!current || !(await deps.subscriptions.remove(current.id, req.user.id)))
        throw new Refusal('subscription_not_found');
      // Routing stopped with the subscription, so a failure here only leaves names to clear.
      if (current.madeBy === 'agent') {
        await deps.watches
          ?.end(current.id, req.user.id)
          .catch((error: unknown) =>
            logger.warn(
              '[events] watches of a removed subscription were kept',
              getSafeErrorMetadata(error),
            ),
          );
      }
      // What its events did goes with it; a failure here leaves entries for the TTL to remove.
      await deps.log
        ?.forget?.(current.id, req.user.id)
        .catch((error: unknown) =>
          logger.warn(
            '[events] event log of a removed subscription was kept',
            getSafeErrorMetadata(error),
          ),
        );
      await deps.tokens?.changed(current.connection);
      res.status(204).end();
    }),

    activity: handler(async (req, res) => {
      const before = startOf((req.query as { before?: unknown }).before);
      const [bounds, current] = await Promise.all([deps.bounds?.(), mine(req)]);
      if (!current) throw new Refusal('subscription_not_found');
      const found = await deps.connections.get(current.connection);
      if (!found || (await visibleConnections([found], req.user)).length === 0)
        throw new Refusal('connection_not_found');
      const size = bounds?.activity ?? RUN_DEFAULTS.activity;
      const entries =
        (await deps.log?.list(
          { subscription: current.id, owner: req.user.id },
          { ...(before != null && { before }), connections: [found.id], limit: size + 1 },
        )) ?? [];
      const page = entries.slice(0, size);
      const keys = page.flatMap((entry) => (entry.delivery != null ? [entry.delivery] : []));
      const read =
        keys.length === 0
          ? []
          : deps.runs?.delivered?.(
              {
                subject: { kind: 'subscription', id: current.id },
                owner: req.user.id,
                tenantId: req.user.tenantId ?? null,
              },
              keys,
            );
      const [runs, receipts] = await Promise.all([read, readReceipts(page, req.user, req.user.id)]);
      const byKey = new Map((runs ?? []).map(({ key, run }) => [key, run] as const));
      const runOf = (entry: EventLogEntry) =>
        entry.delivery != null ? byKey.get(entry.delivery) : undefined;
      const lost = await givenUp(page, runOf);
      const next = entries.length > size ? page[page.length - 1] : undefined;
      res.json({
        activity: page.map((entry) =>
          activityOf(
            entry,
            runOf(entry),
            false,
            entry.delivery != null ? receipts.get(entry.delivery) : undefined,
            true,
            entry.delivery != null && lost.has(entry.delivery),
          ),
        ),
        ...(next != null && { next: cursorOf(next) }),
      });
    }),

    feed: handler(async (req, res) => {
      await across(req, res, { owner: req.user.id });
    }),

    tenantFeed: handler(async (req, res) => {
      await across(req, res, { tenant: true });
    }),

    test: handler(async (req, res) => {
      const { type } = (req.body ?? {}) as { type?: unknown };
      if (typeof type !== 'string' || !isAgentEventType(type))
        throw new Refusal('subscription_invalid');
      const current = await mine(req);
      if (!current) throw new Refusal('subscription_not_found');
      if (!current.events.includes(type)) throw new Refusal('subscription_invalid');
      res.json(preview(current, type));
    }),

    connections: handler(async (req, res) => {
      // The store reads only the caller's side: their tenant's connections, or the tenantless,
      // and of those only the ones shared with the caller. Each says what a subscription on it
      // may set, so an editor offers nothing the server would refuse.
      const [listed, projectSelection] = await Promise.all([
        deps.connections.list(),
        projectSelectionEnabled(),
      ]);
      const allowed = await Promise.all(listed.map((found) => usable(found, req.user)));
      const connections: ConnectionChoice[] = listed
        .filter((entry, i) => !entry.removing && allowed[i])
        .map(({ id, provider, account, status, kind, name }) => ({
          id,
          provider,
          // A token connection is shown by the name its owner gave it, where they gave one.
          account: kind === 'github_token' ? (name ?? account.name) : account.name,
          status,
          shape: {
            ...subscriptionShape({ provider, ...(kind != null && { kind }) }),
            ...(projectSelection && { projectSelection }),
          },
          ...(kind != null && { kind }),
        }));
      res.json({ connections });
    }),

    grants: handler(async (req, res) => {
      const grants: SubscriptionGrantStates = await deps.grantStates({
        ownerId: req.user.id,
        tenantId: req.user.tenantId ?? null,
      });
      res.json(grants);
    }),
    offer: async (req, res) => {
      await grants().draft?.(req, res);
    },
    grant: {
      get: (req, res) => grants().get(req, res),
      confirm: (req, res) => grants().confirm(req, res),
      revoke: (req, res) => grants().revoke(req, res),
    },
  };
}
