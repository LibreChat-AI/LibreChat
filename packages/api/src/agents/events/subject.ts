import { logger, tenantStorage } from '@librechat/data-schemas';
import {
  Permissions,
  grantLifetime,
  PermissionTypes,
  hasNothingToGrant,
  readScheduleMCPOutcomes,
  subscriptionShape,
  canRunSubscriptionManually,
  SUBSCRIPTION_APPROVAL_REASON,
  DEFAULT_RUN_GRANT_LIFETIME_HOURS,
} from 'librechat-data-provider';
import type {
  SubscriptionGrantStorage,
  OwnedRunGrant,
  TriggerRunGeneration,
  RunGrantStorage,
  AgentGraphNode,
  RecordedRunRef,
  Subscriptions,
  TriggerRuns,
  EventStops,
  Watches,
  IUser,
} from '@librechat/data-schemas';
import type {
  RunGrantFailureReason,
  ScheduleMCPOutcome,
  RunGrantView,
  SubscriptionIdentity,
  Subscription,
  Connection,
  ScheduleRunStatus,
  SubscriptionGrantStates,
  WatchHold,
} from 'librechat-data-provider';
import type {
  RunGrantExecution,
  RunGrantExecutionFactory,
  PolicyWording,
} from '~/agents/authority/execution';
import type { SubjectAdapter, SubjectInput, Settle } from '~/agents/authority/subject';
import type { PreflightDeps, PreflightOptions } from '~/agents/authority/preflight';
import type { CreateGenerationJobOptions } from '~/stream/GenerationJobManager';
import type { AgentTriggerExecutionHostDeps } from '~/agents/triggers/host';
import type { AgentTriggerDeliveryFailure } from '~/agents/triggers/engine';
import type { EventProjectDeps, EventProjectRequest } from './project';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { ExecutionContext } from '~/agents/authority/context';
import type { RunGrantService } from '~/agents/authority/service';
import type { RunGrantOfferDeps } from '~/agents/authority/offer';
import type { CheckAccessParams } from '~/middleware/access';
import type { GroupDeps } from '~/agents/authority/groups';
import type { createManualCapSettlement } from './manual';
import type { EventRow } from '~/agents/host/context';
import type { ParsedServerConfig } from '~/mcp/types';
import type { AgentAccess } from '~/schedules/access';
import type { GrantRenewal } from '~/auth/renewal';
import type { RunSettings } from './settings';
import type { ReplyTarget } from './provider';
import type { ReplyDeps } from './reply';
import type { RunRef } from './row';
import {
  BACKGROUND_SIGN_IN_REQUIRED_CODE,
  BACKGROUND_SIGN_IN_REQUIRED_MESSAGE,
} from '~/auth/background/errors';
import {
  createRunGrantExecution,
  grantExecution,
  requireCurrentGrant,
} from '~/agents/authority/execution';
import {
  getAgentTriggerIdempotencyKey,
  parseAgentTriggerEnvelope,
} from '~/agents/triggers/envelope';
import { grantLength, createRunGrantService, RunGrantError } from '~/agents/authority/service';
import { MANUAL_SUBSCRIPTION_EVENT, SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { replyInstructions, deliverReply, replies, replyTarget } from './reply';
import { START_EXPIRED, START_NO_CAPACITY } from '~/agents/triggers/wait';
import { JobCreationDeadlineError } from '~/stream/interfaces/IJobStore';
import { AgentTriggerExecutionError } from '~/agents/triggers/host';
import { admitEventProject, restoreEventProject } from './project';
import { generationBusy } from '~/agents/triggers/bindingResolver';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { createPreflight } from '~/agents/authority/preflight';
import { createRunGrantOffer } from '~/agents/authority/offer';
import { LIST_TIMEOUT_MS } from '~/agents/authority/groups';
import { createReadyCache } from '~/agents/authority/ready';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { manualIdentity, manualRevision } from './manual';
import { createDeadlineAbortSignal } from '~/mcp/utils';
import { getA2AFailureCode } from '~/agents/a2a/errors';
import { lostAccess } from '~/agents/triggers/refused';
import { AGENT_GONE } from '~/agents/authority/settle';
import { getRunSecrets } from '~/agents/host/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { mapWithConcurrency } from '~/utils/promise';
import { isTriggered } from '~/agents/chat/origin';
import { checkAccess } from '~/middleware/access';
import { matchesWatchRevision } from './controls';
import { detachOnAbort } from '~/utils/promises';
import { fromRow, recordOf, toRow } from './row';
import { runSettings } from './settings';
import { describe } from './providers';
import { eventItem } from './item';

/** A subscription's wording. Both strings are read outside this code: by the model and the client. */
export const SUBSCRIPTION_WORDING: PolicyWording = {
  leftOut: 'The owner of this event subscription has not allowed this tool. Continue without it.',
  ask: SUBSCRIPTION_APPROVAL_REASON,
};

export interface SubscriptionInput extends SubjectInput {
  /** The request the trigger host made for the delivery, as the subscription's owner. */
  req: SubjectInput['req'] &
    EventProjectRequest & { user?: { id: string; tenantId?: string; role?: string } };
}

type Adapter = SubjectAdapter<SubscriptionIdentity, SubscriptionInput>;

/** Whose subscriptions: an owner, within their tenant. */
export type SubscriptionOwner = Pick<SubscriptionIdentity, 'ownerId' | 'tenantId'>;

/** Asks `read` once per key; later calls with the same key share the first answer. */
function once<Args extends unknown[], T>(
  read: (...args: Args) => Promise<T>,
  key: (...args: Args) => string,
): (...args: Args) => Promise<T> {
  const kept = new Map<string, Promise<T>>();
  return (...args) => {
    const name = key(...args);
    const found = kept.get(name);
    if (found) return found;
    const answer = read(...args);
    kept.set(name, answer);
    return answer;
  };
}

/**
 * A grant's state as a list of subscriptions reads it. An agent with nothing to allow has
 * nothing withheld from it either, so a grant it lacks is not something to look into.
 */
function shownState({ state, offer, targets, tools }: RunGrantView): RunGrantView['state'] {
  const bare = hasNothingToGrant({ targets, tools });
  // Without an offer nothing could be read, which is not the same as nothing to allow.
  const ended = state === 'missing' || state === 'expired' || state === 'revoked';
  return bare && (ended || (state === 'changed' && offer != null)) ? 'unsupported' : state;
}

/** The subscription a run's context says it acts for, whichever of the run's turns this is. */
function named({ executionContext }: SubscriptionInput): string | undefined {
  const source = executionContext?.source;
  if (source?.type !== 'trigger' || source.subject?.kind !== 'subscription') return;
  return source.subject.id;
}

/**
 * The subscription subject: a delivery an event subscription matched, the resume of a run it
 * started, and the turns that report work such a run sent to the background. Each names the
 * subscription in the run's context, which only the server writes. Its host is built only
 * for a request it claims.
 */
export function subscriptionSubject(
  getHost: () => Pick<SubscriptionHost, 'resolve' | 'execution' | 'settle' | 'close'>,
): Adapter {
  return {
    kind: 'subscription',
    claims: (input) => named(input) != null,
    resolve: (input) => getHost().resolve(input),
    settle: (run) => getHost().settle(run),
    close: (run) => getHost().close(run),
    get execution() {
      return getHost().execution;
    },
  };
}

/** How long a subscription reuses a check that an MCP server is ready, when nothing sets it. */
export const DEFAULT_READY_TTL_SECONDS = 300;

/**
 * Whether the MCP servers a subscription's run would use are ready, for its owner and under
 * its grant. Resolves with every server ready; throws `PreflightError` naming those that are not.
 */
export type SubscriptionPreflight = (
  agentId: string,
  principal: { readonly id: string; readonly tenantId?: string },
  options: Omit<PreflightOptions<SubscriptionIdentity>, 'identity'> & { subscriptionId: string },
) => Promise<ScheduleMCPOutcome[]>;

type StartFailure = Pick<AgentTriggerDeliveryFailure, 'code' | 'status'>;
interface Unrun {
  status: 'refused' | 'missed';
  error: RunRefusalCode | WatchHold | 'not_started' | 'no_capacity';
}

/** What the row says of an event whose delivery failed for good, by the delivery's code. */
const UNRUN: Readonly<Record<string, Unrun>> = {
  [START_NO_CAPACITY]: { status: 'missed', error: 'no_capacity' },
  [START_EXPIRED]: { status: 'missed', error: 'not_started' },
  START_CHANGED: { status: 'refused', error: 'changed' },
  START_OFF: { status: 'refused', error: 'binding_mismatch' },
  START_DENIED: { status: 'refused', error: 'rbac_denied' },
  WATCH_GONE: { status: 'refused', error: 'binding_mismatch' },
  WATCH_STALE: { status: 'refused', error: 'changed' },
  WATCH_NOT_ALLOWED: { status: 'refused', error: 'binding_mismatch' },
  WATCH_ACCESS_LOST: { status: 'refused', error: 'access_lost' },
  WATCH_ACCOUNT_UNLINKED: { status: 'refused', error: 'account_unlinked' },
  WATCH_ACCOUNT_UNSET: { status: 'refused', error: 'account_unset' },
  WATCH_STOPPED: { status: 'refused', error: 'stopped' },
};

/** What a row says of an event that got no run. */
const NO_RUN: ReadonlySet<ScheduleRunStatus> = new Set([
  'skipped_cap',
  'skipped_balance',
  'skipped_overlap',
  'refused',
  'missed',
]);

function unrunOf(failure: StartFailure): Unrun {
  if (UNRUN[failure.code] != null) return UNRUN[failure.code];
  return { status: 'refused', error: lostAccess(failure) ? 'rbac_denied' : 'not_started' };
}

/** The grant failure each refusal by the run record reads as to the run host. */
const RECORD = {
  blocked: 'dependency_unavailable',
  duplicate: 'binding_mismatch',
  capped: 'binding_mismatch',
  ended: 'binding_mismatch',
  stopped: 'binding_mismatch',
  changed: 'binding_mismatch',
  project_unavailable: 'binding_mismatch',
} as const satisfies Record<string, RunGrantFailureReason>;

/**
 * Why a subscription's turn was not run: a refusal by its run record, or the reason the
 * subscription or its grant refused it with.
 */
export type RunRefusalCode = keyof typeof RECORD | RunGrantFailureReason;

/** Whether a refusal is the run record's own, which reads as another grant failure. */
const recorded = (code: RunRefusalCode): code is keyof typeof RECORD => code in RECORD;

/**
 * A turn of a subscription's run that the subscription's host refused, by its own code.
 * From the run record: `blocked`, the record cannot hold the run's row yet; `duplicate`, this
 * delivery already has a run; `capped`, the subscription has started as many runs this hour
 * as it may; `changed`, the subscription was edited after the event was queued; `ended`, the
 * run a resume would continue is no longer active on record. From the subscription and its
 * grant: the grant failure's own reason, such as `binding_mismatch`
 * for one that is off or edited since its grant, `provider_missing` for a connection that is
 * not active, `rbac_denied` for an owner who lost the agent or whom the subscription's
 * connection is no longer shared with.
 *
 * Every one is expected, never retried, and logged once by the host that raises it, as a
 * warning that names the subscription. Whoever catches one says nothing more above debug.
 */
export class RunRefusal extends RunGrantPolicyError {
  readonly refusal: RunRefusalCode;
  constructor(refusal: RunRefusalCode, agentId?: string) {
    super(recorded(refusal) ? RECORD[refusal] : refusal, '', agentId);
    this.name = 'RunRefusal';
    this.refusal = refusal;
    // Said in its own words wherever it is logged or stored. The grant failure it extends is
    // only how the run host knows not to start the run, and that failure's label and server
    // list are an MCP server's: a subscription that is off is not a server to sign in to.
    this.message = `${RUN_REFUSED}: ${refusal}`;
    this.stack = `${this.name}: ${this.message}`;
  }
}

/** What the message of a `RunRefusal` starts with, before its own code. */
export const RUN_REFUSED = 'subscription_run_refused';
const REFUSED = new RegExp(`^${RUN_REFUSED}: ([a-z_]+)$`);

/** Which of a run's turns a trigger is, as a refusal of it is logged. */
function turnOf(source: { resumed: boolean; origin?: unknown }): string {
  if (source.resumed) return 'resume';
  return source.origin ? 'report' : 'delivery';
}

/** How a run outcome counts into its subscription's failure streak. */
function counted(status: string): { failed: boolean } | undefined {
  if (status === 'success') return { failed: false };
  // As for a schedule: an interrupted run, stopped, preempted or cut off by a restart, neither
  // counts as a failure nor ends the streak.
  if (status === 'error' || status === 'skipped_balance') return { failed: true };
  return undefined;
}

/**
 * The stable reasons a run's row may keep, by the fixed text the chat route ends a turn with.
 * Anything else, such as a provider's or a tool's error text, is stored as `run_failed`:
 * the row is read by the owner, and an error's own words may carry what it was given.
 */
const REASONS: Readonly<Record<string, string>> = {
  [AGENT_GONE]: 'rbac_denied',
  [BACKGROUND_SIGN_IN_REQUIRED_MESSAGE]: BACKGROUND_SIGN_IN_REQUIRED_CODE,
  'Scheduled run was stopped': 'stopped',
  'Scheduled run was interrupted before completion': 'preempted',
  'Scheduled run reached its tool call limit before completion': 'step_limit',
  'Scheduled run ended with an error response': 'error_response',
  'Request aborted during initialization': 'initialization_aborted',
};

/**
 * The code a run's row keeps for how it ended; nothing for a run that names no error. A run
 * refused where it was put under its subscription keeps the refusal's own reason, which is
 * one of a fixed set: the refusal's server, agent and wording are not kept.
 */
export function runReason(error?: string): string | undefined {
  if (!error) return undefined;
  const fixed = REASONS[error] ?? getA2AFailureCode(error) ?? REFUSED.exec(error)?.[1];
  if (fixed) return fixed;
  return readScheduleMCPOutcomes(error).find((outcome) => outcome.reason)?.reason ?? 'run_failed';
}

/**
 * The reason a paused run's row keeps when the generation that waited is gone: its owner did
 * not answer before the job store let the paused generation go, or a later turn took its place.
 */
export const APPROVAL_EXPIRED = 'approval_expired';

/** What a resumed turn left its generation's job as, read as how the run was left. */
const LEFT: Readonly<Record<string, Pick<Settle, 'status' | 'error'>>> = {
  requires_action: { status: 'requires_action' },
  error: { status: 'error', error: 'Resumed run failed' },
  aborted: { status: 'interrupted', error: 'Scheduled run was stopped' },
};

/** The generation job store, asked for one conversation's current generation. */
export interface JobSource {
  getJobStore():
    | { getJob(id: string): Promise<{ status: string; createdAt: number; error?: string } | null> }
    | null
    | undefined;
}

function recoveryOrigin(metadata: unknown): { item: string; occurredAt: number } | undefined {
  if (metadata == null || typeof metadata !== 'object' || !('stopOrigin' in metadata)) return;
  const origin = metadata.stopOrigin;
  if (
    origin == null ||
    typeof origin !== 'object' ||
    !('item' in origin) ||
    !('occurredAt' in origin)
  )
    return;
  if (
    typeof origin.item === 'string' &&
    typeof origin.occurredAt === 'number' &&
    Number.isSafeInteger(origin.occurredAt)
  ) {
    return { item: origin.item, occurredAt: origin.occurredAt };
  }
}

type GenerationFence = Pick<
  CreateGenerationJobOptions,
  'expectedPredecessorCreatedAt' | 'rejectActivePredecessor' | 'notAfterMs'
>;

// Shorter than the minimum Stop receipt retention (one day), the generation
// idempotency tombstone and the run row TTL. Requeue does not renew event time.
const STOP_ADMISSION_AGE_MS = 18 * 60 * 60_000;
// Leave one hour of margin below the 25h idempotency TTL, even at the
// largest accepted future webhook skew (six hours).
const STOP_EVENT_CLOCK_SKEW_MS = 6 * 60 * 60_000;
// Do not let an in-flight request outlive the generation epoch grace (five minutes).
const STOP_ADMISSION_MS = 60_000;
// How far apart a save and a run it overlapped may be stamped, on the clocks of two replicas.
const SAVE_OVERLAP_MS = 60_000;

export interface SubscriptionHost extends Pick<Adapter, 'resolve'> {
  fenceGeneration: (
    req: SubscriptionInput['req'],
    context: ExecutionContext | undefined,
    conversationId: string,
  ) => Promise<GenerationFence | undefined>;
  checkManualGrant: (subscription: Subscription) => Promise<void>;
  skipForBalance: NonNullable<AgentTriggerExecutionHostDeps['skipForBalance']>;
  /**
   * Puts an event on record that will never get a run: an item that waits on an answer is told,
   * and a conversation the run was to start for a group is given up, so the next event starts
   * one. Nothing is written for a delivery that has a run on record. A write that fails is
   * thrown, and may be tried again.
   */
  giveUp: (envelope: unknown, failure: StartFailure) => Promise<void>;
  restoreEventProject: (
    job: Parameters<typeof restoreEventProject>[0],
  ) => ReturnType<typeof restoreEventProject>;

  /**
   * Records how a turn of a subscription's run ended, on the row of the generation the turn
   * ran in: the request that started the run, or one that resumes it, on any replica.
   */
  settle: NonNullable<Adapter['settle']>;
  /** Records how a resumed turn left the run, read from its generation's job. */
  close: NonNullable<Adapter['close']>;
  /** The deployment's bounds on a subscription's runs, as its config now sets them. */
  bounds: () => Promise<RunSettings & { manualRuns?: boolean }>;
  /**
   * Finishes the subscription runs nobody else will: an active run whose own generation is no
   * longer running or paused, ended as interrupted, which does not count into its streak, and
   * an ended run whose subscription step never landed. A run whose generation waits for its
   * owner is left paused for as long as the generation is kept. Only a settle records a run's
   * real outcome. Run as the system; answers how many it finished.
   */
  reconcile: () => Promise<number>;
  /**
   * Posts the answer of a run that ended in the process it was handed to. Settles once the answer
   * is claimed on the run's row, and fails when that could not be written.
   */
  takeAnswer: (row: EventRow, owner: string) => Promise<void>;
  /** What the owner may allow the subscription's runs, and the grant they made. */
  service: RunGrantService<SubscriptionIdentity>;
  /**
   * The state of the grant every subscription of one owner holds, by subscription id, as
   * `service.view` would read each, and from when until when each in force is. A subscription whose grant
   * cannot be read is left out.
   */
  grantStates: (owner: SubscriptionOwner) => Promise<SubscriptionGrantStates>;
  /** Renews the grants of an owner who has signed in; see `RunGrantService.refresh`. */
  renewGrants: GrantRenewal;
  execution: RunGrantExecutionFactory<SubscriptionIdentity>;
  /** Present when the host was given what a readiness check needs. */
  preflight?: SubscriptionPreflight;
}

/**
 * Holds a subscription's runs to what its owner allowed. A subscription is scoped: with no
 * grant its runs load and use none of the agent's tools, whatever schedules are allowed,
 * because the text that starts such a run is written by people outside the deployment.
 *
 * A run starts only while the subscription is live: it exists for this owner and agent, is
 * turned on, its connection is active, its owner may still use the agent, and the grant it
 * holds, if any, was made for the subscription as it now stands. That is asked afresh for
 * every delivery, resume and reporting turn.
 */
export function createSubscriptionHost(deps: {
  storage: SubscriptionGrantStorage;
  /** The owner's subscription by id, or `null`. */
  getSubscription: (id: string, owner: string) => Promise<Subscription | null>;
  /** A connection of the caller's tenant by id, or `null`. */
  getConnection: (id: string) => Promise<Connection | null>;
  findUser: (id: string) => Promise<IUser | null>;
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** The owner's access to the agent now. Only `ok` lets a run start or a grant be made. */
  access: (agentId: string, user: IUser) => Promise<AgentAccess>;
  projects?: Omit<EventProjectDeps, 'getRoleByName' | 'getSubscription' | 'loadOwner'>;
  /**
   * Whether the owner may still use the subscription's connection: it is shared with them.
   * Asked for every turn, so a share taken back stops the runs. Absent, every connection of
   * the tenant is usable, as before sharing.
   */
  usable?: (connection: Connection, user: IUser) => Promise<boolean>;
  isOutOfBalance?: (owner: IUser, agentId?: string) => Promise<boolean>;
  stops?: Pick<EventStops, 'covers' | 'cutoff'>;
  /** The claims subscriptions hold on their groups' conversations. */
  watches?: Pick<Watches, 'list' | 'remove'>;
  generation?: {
    getEpoch: (id: string) => Promise<number>;
    getJob: (id: string) => Promise<
      | {
          createdAt: number;
          status: string;
          metadata?: { idempotencyClientRequestId?: string; terminalPersistencePending?: boolean };
        }
      | null
      | undefined
    >;
    getConvo: (
      owner: string,
      id: string,
      options: { omitMessages: true },
    ) => Promise<object | null>;
  };
  settleManualCap?: ReturnType<typeof createManualCapSettlement>;
  /** The record a subscription's runs are kept in. */
  runs: Pick<
    TriggerRuns,
    | 'get'
    | 'reserve'
    | 'confirmManualAdmission'
    | 'declineAdmission'
    | 'skip'
    | 'pause'
    | 'resume'
    | 'finish'
    | 'settled'
    | 'stranded'
    | 'count'
    | 'answering'
    | 'answered'
    | 'withhold'
  >;
  /** The subscription's hourly count and failure streak. */
  usage: Pick<Subscriptions, 'take' | 'takeManual' | 'tally'>;
  /** The generation job store: which generation a run is, and whether it still runs. */
  jobs: JobSource;
  /**
   * Whether a run of this owner can pause for their approval and wait: what a schedule's run
   * needs to. Absent, it cannot, and a grant offers no tool to ask about.
   */
  canPauseRuns?: (user: IUser) => Promise<boolean>;
  /**
   * The longest a grant this owner makes may last, in hours, as the deployment sets it.
   * Absent, the default every grant has. It bounds the grant only: no value lifts the need
   * for one.
   */
  getMaxLifetimeHours?: (user: IUser) => Promise<number>;
  /** The owner and whether they may run the agent are supplied by this host. */
  enrollment: Omit<RunGrantOfferDeps, 'findUser' | 'canUseRoot' | 'canUseMCP'>;
  /**
   * What lists the tools of a server and the owner's skills, so that a grant names each of
   * them. Absent, an agent's selection of a whole server or of its skills is one item.
   */
  groups?: GroupDeps;
  /** What checking that the servers a run needs are ready reads and connects with. */
  readiness?: Omit<PreflightDeps<SubscriptionIdentity>, 'execution'>;
  /**
   * What posting a run's answer back where its event came from needs. Absent, no run of any
   * subscription replies.
   */
  reply?: Omit<ReplyDeps, 'runs'>;
}): SubscriptionHost {
  // Ready listings this process reuses for subscriptions alone: schedules and keys keep none.
  // How long one is reused is the deployment's `endpoints.agents.events.readyTtlSeconds`, which
  // only librechat.yaml sets, read from the base configuration for every check.
  const ready = createReadyCache({
    ttlMs: async () => {
      const config = await deps.enrollment.getAppConfig({ baseOnly: true });
      const seconds = config?.endpoints?.agents?.events?.readyTtlSeconds;
      return (seconds ?? DEFAULT_READY_TTL_SECONDS) * 1000;
    },
  });
  const loadOwner = async (
    identity: Pick<SubscriptionIdentity, 'ownerId' | 'tenantId'>,
    findUser = deps.findUser,
  ): Promise<IUser | null> => {
    const user = await findUser(identity.ownerId);
    if (!user || (user.tenantId ?? null) !== identity.tenantId) return null;
    user.id = identity.ownerId;
    return user;
  };
  const verification = {
    getSubscription: deps.getSubscription,
    getRoleByName: deps.getRoleByName,
    loadOwner,
  };
  /** Whether the owner's role still allows event subscriptions, and they may run the agent. */
  const canUseAgent = async (agentId: string, user: IUser): Promise<boolean> => {
    const [permitted, access] = await Promise.all([
      checkAccess({
        user,
        getRoleByName: deps.getRoleByName,
        permissionType: PermissionTypes.AGENT_EVENTS,
        permissions: [Permissions.USE],
      }),
      deps.access(agentId, user),
    ]);
    return permitted && access === 'ok';
  };
  const canUseMCP = (user: IUser): Promise<boolean> =>
    checkAccess({
      user,
      getRoleByName: deps.getRoleByName,
      permissionType: PermissionTypes.MCP_SERVERS,
      permissions: [Permissions.USE],
    });

  /**
   * The consent service over one way of reading the owner and their configuration. Given
   * `batch`, it serves one owner's reads of many subscriptions at once: grants come from
   * `batch.storage`, and what depends only on the owner, or on the owner and an agent, is
   * asked once for all of them. Only a service built for one request may keep answers.
   */
  const createService = (
    source: Pick<RunGrantOfferDeps, 'findUser' | 'getAppConfig'>,
    groups?: GroupDeps,
    batch?: { storage: RunGrantStorage<SubscriptionIdentity> },
  ) => {
    const agentOf = (identity: SubscriptionIdentity): string =>
      JSON.stringify([identity.ownerId, identity.tenantId, identity.agentId]);
    const mayUseAgent = batch ? once(canUseAgent, (agentId) => agentId) : canUseAgent;
    const mayUseMCP = batch ? once(canUseMCP, () => '') : canUseMCP;
    const canPauseRuns = deps.canPauseRuns;
    const pauses = canPauseRuns && (batch ? once(canPauseRuns, () => '') : canPauseRuns);
    const getMaxLifetimeHours = deps.getMaxLifetimeHours;
    const lifetime =
      getMaxLifetimeHours && (batch ? once(getMaxLifetimeHours, () => '') : getMaxLifetimeHours);
    // No server is declared for subscriptions, so none is offered as a recipient to bind:
    // the agents' MCP tools are offered among their other tools, by the key the agent has
    // each by, and one that is allowed is called as the owner's own use would call it.
    const offer = createRunGrantOffer<SubscriptionIdentity>(
      { ...deps.enrollment, ...source, canUseRoot: mayUseAgent, canUseMCP: mayUseMCP },
      { resources: () => undefined, otherTools: 'offer', groups },
    );
    // What is offered depends on the owner and the agent alone, never on the subscription.
    const targets = batch ? once(offer.targets, agentOf) : offer.targets;
    const tools = batch ? once(offer.tools, agentOf) : offer.tools;
    const servers = batch ? once(offer.servers, agentOf) : offer.servers;
    const resolveGroups = batch ? once(offer.groups, agentOf) : offer.groups;
    return createRunGrantService<SubscriptionIdentity>({
      storage: batch?.storage ?? deps.storage,
      // A subscription always needs its grant, from the moment it is created.
      getLimits: async (identity) => {
        const user = lifetime && (await loadOwner(identity, source.findUser));
        return {
          enabled: true,
          maxLifetimeHours: user ? await lifetime!(user) : DEFAULT_RUN_GRANT_LIFETIME_HOURS,
          requireAfterMs: 0,
        };
      },
      canUse: async (identity) => {
        const user = await loadOwner(identity, source.findUser);
        return user != null && (await mayUseAgent(identity.agentId, user));
      },
      canUseMCP: async (identity) => {
        const user = await loadOwner(identity, source.findUser);
        return user != null && (await mayUseMCP(user));
      },
      signIn: {
        renews: async (identity) => {
          const user = await loadOwner(identity, source.findUser);
          if (!user) return false;
          const config = await source.getAppConfig(getAppConfigOptionsFromUser(user));
          return config?.endpoints?.agents?.events?.renewGrantsOnSignIn !== false;
        },
        extend: deps.storage.extendRunGrant,
      },
      resolveEnrollment: targets,
      resolveTools: tools,
      resolveServers: servers,
      resolveGroups,
      // A run that asks its owner first waits for them as a schedule's does, so a tool to ask
      // about is offered only where the deployment can hold that wait.
      canPause: async (identity) => {
        const user = await loadOwner(identity, source.findUser);
        return user != null && (await pauses?.(user)) === true;
      },
      extends: true,
      // Other people write the text that starts these runs, so the owner names every tool.
      listed: true,
    });
  };
  const service = createService(
    { findUser: deps.findUser, getAppConfig: deps.enrollment.getAppConfig },
    deps.groups,
  );

  /**
   * Every grant of the owner is read at once, the owner once, and each agent's access and
   * offer once however many of the owner's subscriptions run it. What the service answers for
   * each grant is what `service` would for it alone. Without `groups`, no server and no skill
   * is listed: enough to judge a grant, not to say what its owner could choose.
   */
  const batchService = (
    owned: readonly OwnedRunGrant[],
    user: IUser | null,
    groups?: GroupDeps,
  ) => {
    const snapshots = new Map(
      owned.map(({ identity, snapshot }) => [identity.subscriptionId, snapshot]),
    );
    return createService(
      {
        findUser: async () => user,
        getAppConfig: once(deps.enrollment.getAppConfig, (options) => JSON.stringify(options)),
      },
      groups,
      {
        storage: {
          ...deps.storage,
          readRunGrant: async (identity) => snapshots.get(identity.subscriptionId) ?? null,
        },
      },
    );
  };

  const grantStates: SubscriptionHost['grantStates'] = async (owner) => {
    const [owned, user] = await Promise.all([
      deps.storage.readOwnedRunGrants(owner),
      loadOwner(owner),
    ]);
    const { groups } = deps;
    // A list says how each grant stands, which no server has to be asked for.
    const batch = batchService(
      owned,
      user,
      groups && {
        listSkills: once(
          // Nor is any skill shown there, so none a grant still holds has to be named.
          async (user: IUser, agents: readonly AgentGraphNode[]) => ({
            ...(await groups.listSkills(user, agents)),
            name: undefined,
          }),
          (_user: IUser, agents: readonly AgentGraphNode[]) =>
            JSON.stringify(agents.map(({ id }) => id)),
        ),
      },
    );
    const states: SubscriptionGrantStates['states'] = {};
    const ends: Record<string, number> = {};
    const given: Record<string, number> = {};
    await Promise.all(
      owned.map(async ({ identity, snapshot }) => {
        try {
          const view = await batch.view(identity);
          const state = shownState(view);
          states[identity.subscriptionId] = state;
          if (state !== 'active' || view.expiresAtMs == null || !snapshot.enrollment) return;
          ends[identity.subscriptionId] = view.expiresAtMs;
          given[identity.subscriptionId] = view.expiresAtMs - grantLength(snapshot.enrollment);
        } catch (error) {
          // A grant its own read would refuse is left out, as that read leaves it unshown.
          if (!(error instanceof RunGrantError)) throw error;
        }
      }),
    );
    return { states, ends, given };
  };

  const renewGrants: GrantRenewal = async (owner, { signal, concurrency }) => {
    const owned = await deps.storage.readOwnedRunGrants(owner);
    // One its owner turned off is theirs to start again; one the server stopped stays stopped.
    const held = owned.filter(
      ({ snapshot }) =>
        snapshot.enrollment != null && (snapshot.enabled || snapshot.suspended === true),
    );
    // Most people who sign in have none, and then nothing more is read.
    if (held.length === 0) return;
    // What a server or the skills have now changes nothing here: only the end of a grant moves.
    const batch = batchService(held, await loadOwner(owner));
    await mapWithConcurrency(held, concurrency, async ({ identity }) => {
      if (signal.aborted) return;
      try {
        const grant = await batch.refresh(identity, { signal });
        if (grant?.renewed)
          logger.info(
            `[signIn] Renewed what subscription ${identity.subscriptionId} may use from ` +
              `${new Date(grant.endedAtMs).toISOString()} to ` +
              new Date(grant.expiresAtMs).toISOString(),
          );
      } catch (error) {
        logger.warn(
          `[signIn] Could not renew what subscription ${identity.subscriptionId} may use`,
          getSafeErrorMetadata(error),
        );
      }
    });
  };

  const granted = createRunGrantExecution<SubscriptionIdentity>({
    storage: {
      ...deps.storage,
      // A grant made for an earlier revision of the subscription allows nothing: the owner has
      // not seen what it would now allow. It is read as no grant, so the run goes on with none
      // of the tools and says so, where refusing it would fail every event until the failures
      // turned the subscription off.
      async readRunGrant(identity) {
        const snapshot = await deps.storage.readRunGrant(identity);
        if (!snapshot?.enrollment) return snapshot;
        if (snapshot.enrollment.scheduleRevision === snapshot.configRevision) return snapshot;
        const { revoked } = grantLifetime(snapshot.enrollment);
        return {
          ...snapshot,
          enrollment: null,
          lapsed: revoked ? 'consent_revoked' : 'binding_mismatch',
        };
      },
    },
    async loadAuthorization(identity) {
      // Private to this attempt. The owner and their configuration are read once and shared
      // by the access check and the offer; nothing resolved here outlives it.
      const user = await loadOwner(identity);
      const config = user
        ? await deps.enrollment.getAppConfig({
            ...getAppConfigOptionsFromUser(user),
            failClosed: true,
          })
        : undefined;
      return {
        authority: createService({ findUser: async () => user, getAppConfig: async () => config })
          .authority,
      };
    },
    // Asked of nothing and never false: no setting lifts it.
    requiresGrant: async () => true,
    // The grant covers the whole run: the agents' other tools load only if it lists them.
    coversTools: true,
    // And with no grant, nothing a grant could list is loaded at all.
    scoped: true,
    // It names each tool and skill, for an agent that selects them as a whole too.
    singles: {
      serverNames: async (identity, signal) => {
        const user = await loadOwner(identity);
        if (!user) return [];
        const config = await deps.enrollment.getAppConfig({
          ...getAppConfigOptionsFromUser(user),
          failClosed: true,
        });
        // Only the names are read, so nothing the operator wrote has to be inspected.
        const raw = (config?.mcpConfig ?? {}) as Record<string, ParsedServerConfig>;
        const { discoveryTimeoutMs = LIST_TIMEOUT_MS } = config?.mcpSettings?.catalogRecovery ?? {};
        const servers = await detachOnAbort(
          deps.enrollment.getServers(user, raw),
          createDeadlineAbortSignal(Date.now() + discoveryTimeoutMs, signal),
        );
        return Object.keys(servers);
      },
    },
    // A background task's completion turn finds the subscription by the trigger the task kept.
    detaches: true,
    wording: SUBSCRIPTION_WORDING,
    // A call the server refused for the owner's sign-in: that server is checked afresh next time.
    rejected: (identity, server) => ready.forget(identity.ownerId, server),
  });
  /**
   * The same, as a run is put under it. A run that cannot be put under its subscription's
   * grant, because the grant was made for the subscription as it stood before an edit or the
   * subscription is gone, is refused in the subscription's own words and logged here once.
   * Anything unexpected reaches the caller as it is.
   */
  const execution: RunGrantExecutionFactory<SubscriptionIdentity> = {
    resolve: granted.resolve,
    async attach(context, identity, ...rest) {
      const placed = await granted.attach(context, identity, ...rest).catch((error: unknown) => {
        if (!(error instanceof RunGrantPolicyError) || error instanceof RunRefusal) throw error;
        throw refusal(error.failure.reason, identity);
      });
      if (!placed) throw refusal('binding_mismatch', identity);
      return placed;
    },
  };
  const check =
    deps.readiness &&
    createPreflight<SubscriptionIdentity>({ ...deps.readiness, execution: granted }, {}, ready);
  const preflight: SubscriptionPreflight | undefined =
    check &&
    ((agentId, principal, { subscriptionId, ...options }) =>
      check(agentId, principal, {
        ...options,
        identity: {
          subscriptionId,
          ownerId: principal.id,
          tenantId: principal.tenantId ?? null,
          agentId,
          invocationMode: 'delegated',
        },
      }));

  /**
   * The generation running in a request's conversation: the one the request created for a
   * delivery, or the paused one a resume continues. Its key and when it was created name it
   * among every turn of the conversation, and the run's row holds both.
   */
  async function generating(
    req: SubscriptionInput['req'],
  ): Promise<Required<TriggerRunGeneration> | undefined> {
    const id = req.body?.conversationId;
    if (typeof id !== 'string' || !id) return undefined;
    const job = await deps.jobs.getJobStore()?.getJob(id);
    return job == null ? undefined : { conversationId: id, jobCreatedAt: new Date(job.createdAt) };
  }

  const agentsConfig = async () =>
    (await deps.enrollment.getAppConfig({ baseOnly: true }))?.endpoints?.agents;
  const eventConfig = async () => (await agentsConfig())?.events;
  const settings = async (): Promise<RunSettings> => runSettings(await eventConfig());
  /**
   * The runs an hour a subscription may start now. One the `subscribe` tool made is held to the
   * operator's present limit for that tool as well, whatever it was made with.
   */
  const hourly = (subscription: Subscription, config: Awaited<ReturnType<typeof agentsConfig>>) => {
    const bounds = runSettings(config?.events);
    const made = subscription.madeBy === 'agent' ? config?.subscribe?.maxPerHour : undefined;
    return Math.min(
      subscription.cap?.perHour ?? bounds.perHour,
      bounds.maxPerHour,
      made ?? bounds.maxPerHour,
    );
  };
  const checkManualGrant: SubscriptionHost['checkManualGrant'] = async (subscription) => {
    const identity = manualIdentity(subscription);
    requireCurrentGrant(identity, subscription.revision, await deps.storage.readRunGrant(identity));
  };

  function eventDetail(req: SubscriptionInput['req']): unknown {
    const body = req.body as {
      agentTrigger?: { detail?: unknown };
      agentEvent?: { detail?: unknown };
    };
    return body?.agentTrigger?.detail ?? body?.agentEvent?.detail;
  }

  function destination(req: SubscriptionInput['req']): ReplyTarget | null {
    return replyTarget(eventDetail(req));
  }

  async function fenceGeneration(
    req: SubscriptionInput['req'],
    context: ExecutionContext | undefined,
    conversationId: string,
  ): Promise<GenerationFence | undefined> {
    const source = context?.source;
    const user = req.user;
    if (!isTriggered(req) || source?.type !== 'trigger' || source.resumed || !user) return;
    const ref = recordOf(context);
    const event = source.delivery?.event;
    const item = eventItem(eventDetail(req));
    if (
      ref == null ||
      event == null ||
      item == null ||
      !describe(item.split(':', 1)[0])?.stopEvents?.(item)?.includes(event.type)
    )
      return;
    const { stops, generation } = deps;
    if (stops == null || generation == null)
      throw refusal('dependency_unavailable', { subscriptionId: ref.subject.id });

    const now = Date.now();
    const notAfterMs = Math.min(event.occurredAt + STOP_ADMISSION_AGE_MS, now + STOP_ADMISSION_MS);
    if (
      !Number.isSafeInteger(notAfterMs) ||
      now >= notAfterMs ||
      event.occurredAt > now + STOP_EVENT_CLOCK_SKEW_MS
    )
      throw new JobCreationDeadlineError();
    // Sample the epoch BEFORE durable reads. The store rejects a change between
    // this check and createJob, even if the replacement has already finished.
    const epoch = await generation.getEpoch(conversationId);
    const [subscription, existing] = await Promise.all([
      deps.getSubscription(ref.subject.id, user.id),
      deps.runs.get(ref, ['status']),
    ]);
    const identity = { subscriptionId: ref.subject.id, agentId: context?.agentId };
    if (existing != null) throw refusal('duplicate', identity);
    const fire = req.body?.agentTrigger;
    const metadata =
      fire != null && typeof fire === 'object' && 'metadata' in fire ? fire.metadata : undefined;
    if (
      !subscription?.enabled ||
      subscription.user !== user.id ||
      (subscription.tenantId ?? null) !== (user.tenantId ?? null) ||
      subscription.agentId !== context?.agentId ||
      (fire != null
        ? (manualRevision(metadata) ?? 0) !== subscription.revision
        : !matchesWatchRevision(eventDetail(req), subscription.revision))
    ) {
      const own =
        subscription?.user === user.id &&
        (subscription.tenantId ?? null) === (user.tenantId ?? null);
      const edited =
        own &&
        subscription.enabled &&
        subscription.agentId === context?.agentId &&
        (fire == null || manualRevision(metadata) != null);
      const reason = edited ? 'changed' : 'binding_mismatch';
      if (own) await decline(ref, subscription, reason, req);
      throw refusal(reason, identity);
    }
    const scope = { id: subscription.connection, tenantId: subscription.tenantId };
    const original = recoveryOrigin(metadata);
    const [covered, cutoff, job, conversation] = await Promise.all([
      stops.covers(scope, item, event.occurredAt),
      original != null ? stops.cutoff(scope, original.item, original.occurredAt) : undefined,
      fire != null && epoch !== 0 ? generation.getJob(conversationId) : undefined,
      fire != null
        ? generation.getConvo(user.id, conversationId, { omitMessages: true })
        : undefined,
    ]);
    if (original != null && cutoff == null) throw refusal('binding_mismatch', identity);
    if (covered || (cutoff != null && event.occurredAt <= cutoff)) {
      const written = await deps.runs.skip(ref, {
        user: user.id as never,
        ...(user.tenantId != null && { tenantId: user.tenantId }),
        configRevision: subscription.revision,
        status: 'refused',
        error: 'stopped',
        stopItem: item,
      });
      if (written != null && 'conflict' in written) throw refusal('blocked', identity);
      if (written != null) await deps.runs.settled(ref);
      throw refusal('stopped', identity);
    }
    // Initial fire may install no predecessor or retry its own failed setup,
    // never replace somebody else's epoch or resurrect a persisted chat.
    // Recovery carries the exact predecessor approved by the watch resolver.
    const expected = req.body?.expectedPredecessorCreatedAt;
    const recovery = original != null;
    const same =
      job?.createdAt === epoch &&
      !generationBusy(job) &&
      job.metadata?.idempotencyClientRequestId === ref.delivery.key;
    if (
      fire != null &&
      (conversation != null || (!same && (recovery ? epoch !== expected : epoch !== 0)))
    ) {
      throw refusal('duplicate', identity);
    }
    return { expectedPredecessorCreatedAt: epoch, rejectActivePredecessor: true, notAfterMs };
  }

  /**
   * Where the run posts its answer back, kept on its row: for a subscription that asks to reply
   * on a provider that can, and for an item that waits on an answer whatever was asked, such as
   * a Linear agent session. Nothing for an event about no item, or with no reply configured.
   */
  function answers(
    subscription: Subscription,
    connection: Connection,
    target: ReplyTarget | null,
  ): { reply?: ReplyTarget; waiting?: boolean } {
    if (deps.reply == null || target == null) return {};
    const asked =
      subscription.window?.scope !== 'group' &&
      replies(subscription) &&
      subscriptionShape(connection).reply === true;
    if (asked) return { reply: target };
    return deps.reply.awaits(connection, target) ? { reply: target, waiting: true } : {};
  }

  /**
   * Where a refused delivery's answer would have gone, for an item that waits on one whatever
   * its subscription chose; `null` for any other, which is told nothing of a run that never was.
   */
  async function awaited(
    subscription: Subscription,
    detail: unknown,
  ): Promise<{ item: string; thread?: string } | null> {
    if (deps.reply == null) return null;
    const target = replyTarget(detail);
    if (target == null) return null;
    const connection = await deps.getConnection(subscription.connection);
    return connection != null && deps.reply.awaits(connection, target) ? target : null;
  }

  /**
   * Claims an ended run's answer on its row and posts it. Resolves once it is claimed; the post
   * itself runs on, as the chat route's cleanup does. Rejects when it could not be claimed.
   */
  async function post(ref: RunRef, owner: string, status: string): Promise<void> {
    const reply = deps.reply;
    if (reply == null) return;
    const claimed = await deps.runs.answering(ref);
    if (claimed == null) return;
    void deliverReply(
      { ...reply, runs: deps.runs },
      {
        ref,
        claimed,
        key: ref.delivery.key,
        owner,
        status,
        connection: async () => {
          const subscription = await deps.getSubscription(ref.subject.id, owner);
          return subscription == null ? null : deps.getConnection(subscription.connection);
        },
      },
    );
  }

  /**
   * Posts an ended run's answer back, after its outcome landed. Resolves once the post is claimed
   * on the row, so the row may be marked settled. Rejects when it was not: the row then still owes
   * it to the sweep. For a run that was handed over the web process does both, which has the
   * connection's sign-in.
   */
  async function answer(ref: RunRef, owner: string, status: string): Promise<void> {
    if (deps.reply == null) return;
    const secrets = getRunSecrets();
    if (secrets) return secrets.answer(toRow(ref));
    await post(ref, owner, status);
  }

  /** The row says how the run ended. Without that nothing may pass for a success. */
  const takeAnswer: SubscriptionHost['takeAnswer'] = (row, owner) =>
    post(fromRow(row), owner, 'error');

  /**
   * The unique run row claims the delivery before its hourly debit. A lost or failed debit
   * cannot start an uncounted run: a retry sees the reservation and does not debit or run it.
   */
  async function start(
    ref: RunRef,
    subscription: Subscription,
    owner: IUser,
    req: SubscriptionInput['req'],
    connection: Connection,
  ) {
    // The conversation is the generation's own key, fixed before the run is initialized, so
    // a sweep can ask whether the run's generation still lives from the moment it is on record.
    const conversationId = req.body?.conversationId;
    const named = typeof conversationId === 'string' && conversationId ? conversationId : undefined;
    // The generation this request created for the run, before the run was initialized: a later
    // turn in the same conversation is another generation, created at another time. The row
    // holds it, and it is what a later settle of the run is held to.
    const generation = await generating(req);
    const target = deps.reply != null ? destination(req) : null;
    const stops = deps.stops;
    const item = stops == null ? undefined : eventItem(eventDetail(req));
    const stopItem =
      item != null && describe(connection.provider)?.stopEvents?.(item) != null ? item : undefined;
    const { reply, waiting } = answers(subscription, connection, target);
    const row = {
      user: owner.id as never,
      ...(owner.tenantId != null && { tenantId: owner.tenantId }),
      ...(named && { conversationId: named }),
      ...(generation && { jobCreatedAt: generation.jobCreatedAt }),
      firedAt: new Date(),
      configRevision: subscription.revision,
      ...(reply != null && { reply }),
      ...(stopItem != null && { stopItem }),
    };
    const perHour = hourly(subscription, await agentsConfig());
    const reserved = await deps.runs.reserve(ref, row);
    if ('conflict' in reserved) {
      const code = reserved.conflict === 'blocked' ? 'blocked' : 'duplicate';
      throw refusal(code, identityOf(subscription));
    }
    // Publish the exact generation first. If Stop misses this reservation, its receipt
    // is already visible here; if it lands after this read, Stop can flag and abort this row.
    if (
      stopItem != null &&
      (Date.now() >= ref.delivery.event.occurredAt + STOP_ADMISSION_AGE_MS ||
        (await stops?.covers(connection, stopItem, ref.delivery.event.occurredAt)))
    ) {
      const ended = await deps.runs.declineAdmission(ref, 'refused', {
        generation,
        keepReply: false,
        stopped: true,
      });
      if (ended) await deps.runs.settled(ref);
      throw refusal('stopped', identityOf(subscription));
    }
    const usage = await deps.usage.take(subscription.id, owner.id, perHour, subscription.revision);
    if (usage !== 'taken') {
      const capped = usage === 'capped';
      const status = capped ? 'skipped_cap' : 'refused';
      // An optional destination stays private on a stale refusal. An acknowledged session
      // still needs an answer, even though this reservation cannot run.
      const keepReply =
        !capped &&
        reply != null &&
        (waiting === true || deps.reply?.awaits(connection, reply) === true);
      const ended = await deps.runs.declineAdmission(ref, status, { generation, keepReply });
      if (ended && (capped || keepReply))
        await answer(ref, owner.id, status).catch((error: unknown) =>
          logger.warn('[events] an answer is left to the sweep', getSafeErrorMetadata(error)),
        );
      throw refusal(capped ? 'capped' : 'binding_mismatch', identityOf(subscription));
    }
    return reply;
  }

  async function startManual(
    ref: RunRef,
    subscription: Subscription,
    req: SubscriptionInput['req'],
    binding: NonNullable<RunGrantExecution['admission']>,
    signal?: AbortSignal,
  ): Promise<void> {
    const identity = manualIdentity(subscription);
    const [generation, config] = await Promise.all([generating(req), agentsConfig()]);
    if (!generation || config?.events?.enabled !== true || config.events.manualRuns !== true)
      throw refusal('binding_mismatch', identity);
    signal?.throwIfAborted();
    const reserved = await deps.runs.reserve(ref, {
      user: identity.ownerId as never,
      ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
      ...generation,
      manualAdmitted: false,
      firedAt: new Date(),
      configRevision: subscription.revision,
    });
    if ('conflict' in reserved)
      throw refusal(reserved.conflict === 'blocked' ? 'blocked' : 'duplicate', identity);
    const perHour = hourly(subscription, config);
    const usage = await deps.usage.takeManual(
      identity,
      { ...binding, revision: subscription.revision },
      perHour,
    );
    if (usage === 'taken') {
      if (!(await deps.runs.confirmManualAdmission(ref, generation)))
        throw refusal('binding_mismatch', identity);
      return;
    }
    const capped = usage === 'capped';
    const ended = await deps.runs.declineAdmission(ref, capped ? 'skipped_cap' : 'refused', {
      generation,
      keepReply: false,
    });
    if (ended && capped) {
      await accountManualCap(ref, identity.ownerId, identity.tenantId).catch((error: unknown) => {
        logger.warn('[events] manual cap bookkeeping deferred', getSafeErrorMetadata(error));
      });
    }
    throw refusal(capped ? 'capped' : 'binding_mismatch', identity);
  }

  /** The subscription a refusal is logged for, and the agent it reads as refusing. */
  function identityOf({ id, agentId }: Subscription): { subscriptionId: string; agentId: string } {
    return { subscriptionId: id, agentId };
  }

  /**
   * A turn the host refuses, logged here and nowhere else above debug: once, as a warning,
   * under what happened and for which subscription, with no stack. Every refusal the host
   * raises is made here, so none reaches a log as an error or under an MCP label.
   */
  function refusal(
    code: RunRefusalCode,
    { subscriptionId, agentId }: { subscriptionId: string; agentId?: string },
    turn = 'run',
  ): RunRefusal {
    logger.warn(`[events] subscription ${subscriptionId}: ${turn} refused (${code})`);
    return new RunRefusal(code, agentId);
  }

  /**
   * Leaves a row for a delivery refused before its run began, so its owner can see that an
   * event arrived and why nothing ran. It is a skip: no run started, so it is never retried
   * and counts neither for nor against the failure streak. Nothing is written while the
   * record cannot hold a subscription's row, or for a delivery that already has one. A row
   * that cannot be written does not change the refusal.
   */
  async function decline(
    ref: RunRef,
    subscription: Subscription,
    reason: RunRefusalCode,
    req: SubscriptionInput['req'],
    manual = false,
  ): Promise<void> {
    try {
      const outcome = { status: 'refused', error: reason } as const;
      await recordUnrun(ref, subscription, manual ? undefined : eventDetail(req), outcome);
    } catch (error) {
      logger.warn(
        '[events] a refused delivery could not be put on record',
        getSafeErrorMetadata(error),
      );
    }
  }

  /**
   * The one step that puts an event no run will come for on record, and tells an item that waits
   * on an answer, such as a Linear session told an agent took it up. The row owes that answer
   * until the post is claimed, so the sweep posts one a crash left out. A delivery that already
   * has a row keeps it; answers whether the row says the event got no run.
   */
  async function recordUnrun(
    ref: RunRef,
    subscription: Subscription,
    detail: unknown,
    outcome: Unrun,
  ): Promise<boolean> {
    const waiting = await awaited(subscription, detail);
    const written = await deps.runs.skip(ref, {
      user: subscription.user as never,
      ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
      configRevision: subscription.revision,
      ...outcome,
      ...(waiting != null && { reply: waiting }),
    });
    if (written == null) return false;
    if ('conflict' in written) throw new Error('The event cannot be put on record yet');
    if (waiting != null) await answer(ref, subscription.user, outcome.status);
    await deps.runs.settled(ref);
    return true;
  }

  const giveUp: SubscriptionHost['giveUp'] = (value, failure) => {
    const envelope = parseAgentTriggerEnvelope(value);
    const { userId, tenantId } = envelope.principal;
    return tenantStorage.run({ userId, tenantId }, () => recordGivenUp(envelope, failure));
  };

  async function recordGivenUp(
    envelope: AgentTriggerEnvelope,
    failure: StartFailure,
  ): Promise<void> {
    const { source, occurredAt, payload } = envelope.event;
    if (source.type !== SUBSCRIPTION_SOURCE || envelope.mode === 'steer') return;
    const owner = envelope.principal.userId;
    const subscription = await deps.getSubscription(source.id, owner);
    if (subscription == null) return;
    const ref: RunRef = {
      subject: { kind: 'subscription', id: source.id },
      delivery: { key: getAgentTriggerIdempotencyKey(envelope), event: { occurredAt } },
    };
    const manual = envelope.event.type === MANUAL_SUBSCRIPTION_EVENT;
    const outcome = unrunOf(failure);
    // Neither a manual start nor what a Stop covers has anyone waiting for an answer.
    const unheard = manual || outcome.error === 'stopped';
    const unrun = await recordUnrun(ref, subscription, unheard ? undefined : payload, outcome);
    const conversationId = envelope.mode === 'fire' ? envelope.run?.conversationId : undefined;
    if (conversationId == null) return;
    // A row from before may say so as well, as for an event over its trigger's hourly limit.
    const status = unrun ? undefined : (await deps.runs.get(ref, ['status']))?.status;
    if (!unrun && (status == null || !NO_RUN.has(status))) return;
    // The conversation it was to start for a group will not be: the next event starts another.
    const claims = (await deps.watches?.list(owner, conversationId)) ?? [];
    await Promise.all(
      claims.flatMap(({ id, origin }) =>
        origin === envelope.event.id ? [deps.watches?.remove(id, owner)] : [],
      ),
    );
  }

  /**
   * Whether a later turn of a run, one that resumes it or reports work it left behind, may
   * stand under the subscription's grant. A run begun before an edit does not: its text was
   * read under the old instructions, and the grant for the new ones was not made for it.
   */
  async function continues(
    identity: SubscriptionIdentity,
    subscription: Subscription,
    delivery: RecordedRunRef['delivery'] | undefined,
  ): Promise<boolean> {
    const grant = (await deps.storage.readRunGrant(identity))?.enrollment;
    if (!grant) return true;
    if (grant.scheduleRevision !== subscription.revision) return false;
    if (delivery?.key == null) return true;
    const row = await deps.runs.get(
      { subject: { kind: 'subscription', id: subscription.id }, delivery },
      ['revision', 'firedAt'],
    );
    // Turning it off and on moves the revision and keeps the grant, which is then the older. One
    // made about when the run began may be a save the run missed, so it does not carry it on.
    return (
      row == null ||
      row.revision === subscription.revision ||
      row.firedAt == null ||
      (grant.grantedAtMs ?? Infinity) + SAVE_OVERLAP_MS <= +row.firedAt
    );
  }

  /**
   * Whether the person chose no tools for what this turn is about. Where the turn's item is not
   * known, or it gathers several, one such choice in the chat is enough.
   */
  async function bare(
    req: SubscriptionInput['req'],
    subscription: Subscription,
    delivery: RecordedRunRef['delivery'] | undefined,
  ): Promise<boolean> {
    const conversationId = req.body?.conversationId;
    if (subscription.madeBy !== 'agent' || typeof conversationId !== 'string') return false;
    const held = (await deps.watches?.list(subscription.user, conversationId)) ?? [];
    const without = held.filter(
      (watch) => watch.subscription === subscription.id && watch.tools === false,
    );
    if (without.length === 0) return false;
    const detail = eventDetail(req);
    if (detail != null && typeof detail === 'object' && 'groupWindow' in detail) return true;
    const item =
      eventItem(detail) ??
      (delivery?.key == null
        ? undefined
        : (
            await deps.runs.get(
              { subject: { kind: 'subscription', id: subscription.id }, delivery },
              ['stopItem'],
            )
          )?.stopItem);
    return item == null || without.some((watch) => watch.item === item);
  }

  /** Puts on record that a run goes without tools, once however often it is told. */
  function withholding(ref: RunRef): (reason: RunGrantFailureReason) => void {
    let told = false;
    return (reason) => {
      if (told) return;
      told = true;
      void deps.runs.withhold(ref, reason).catch((error: unknown) => {
        logger.warn(
          '[events] a run without tools could not be put on record',
          getSafeErrorMetadata(error),
        );
      });
    };
  }

  /**
   * Moves the paused run a resume continues back among the started ones. The run is the one
   * its row says this generation is; a resume of a run that ended meanwhile, as one whose
   * approval was left too long does, is refused before any tool it approved is run.
   */
  async function resume(ref: RunRef, req: SubscriptionInput['req'], agentId: string) {
    const generation = await generating(req);
    const resumed = generation ? await deps.runs.resume(ref, generation) : null;
    if (resumed == null)
      throw refusal('ended', { subscriptionId: ref.subject.id, agentId }, 'resume');
    return resumed.reply;
  }

  /**
   * Ends the run a resume would have continued, when the subscription is no longer live: it
   * is interrupted, as a schedule turned off before its approval is, and keeps why.
   */
  async function halt(ref: RunRef, owner: string, req: SubscriptionInput['req'], reason: string) {
    const generation = await generating(req);
    if (!generation) return;
    const ended = await deps.runs.finish(ref, { status: 'interrupted', error: reason, generation });
    if (ended != null) await account(ref, owner, ended.status, ended.revision);
  }

  async function accountManualCap(ref: RunRef, owner: string, tenantId: string | null) {
    if (
      !(await deps.settleManualCap?.({
        deliveryKey: ref.delivery.key,
        subscription: ref.subject.id,
        owner,
        tenantId,
      }))
    )
      return false;
    await deps.runs.settled(ref);
    return true;
  }

  /**
   * The subscription's own step for a run that ended: its answer posted back, its failure
   * streak, then the mark. Every path that ends a run comes through here: a settle, a halt, the
   * sweep. The post is claimed on the row, so a path taken twice posts once.
   */
  async function account(ref: RunRef, owner: string, status: string, revision?: number) {
    await answer(ref, owner, status);
    const count = counted(status);
    // The row records that its run was counted, by the one writer that marks it, so a replay
    // counts nothing however many runs were counted since. Marked first: a crash before the
    // tally leaves the run uncounted, never counted twice.
    if (count && (await deps.runs.count(ref))) {
      const { failures } = await settings();
      // Fenced on the revision the run started under: a run older than the owner's last edit,
      // or than turning it back on, does not count into the streak that edit started.
      const run = { key: ref.delivery.key, ...count, ...(revision != null && { revision }) };
      await deps.usage.tally(ref.subject.id, owner, run, failures);
    }
    await deps.runs.settled(ref);
  }

  /**
   * Whether a write that changed nothing was refused only because the run had already ended:
   * the row is this generation's. A row of another generation, or none, was never this turn's
   * to settle.
   */
  async function own(ref: RunRef, generation: TriggerRunGeneration): Promise<boolean> {
    const row = await deps.runs.get(ref, ['jobCreatedAt']);
    return row?.jobCreatedAt != null && +row.jobCreatedAt === +generation.jobCreatedAt;
  }

  async function settle(run: Settle): Promise<boolean> {
    const ref = recordOf(run.executionContext);
    const owner = run.executionContext?.principal.userId;
    // A run is settled by the generation its row holds, not by which request or replica the
    // turn ran on: the request that started it, or one that resumes it after a restart. A
    // delivery refused as a duplicate names the same row from another generation, and a turn
    // that created no generation put no run on record.
    if (!ref || !owner || run.jobCreatedAt == null) return true;
    const generation: TriggerRunGeneration = {
      jobCreatedAt: new Date(run.jobCreatedAt),
      ...(run.conversationId && { conversationId: run.conversationId }),
    };
    if (run.status === 'requires_action') {
      const held = await deps.runs.pause(ref, {
        ...(run.conversationId && { conversationId: run.conversationId }),
        ...(run.checkpointNamespace && { checkpointNamespace: run.checkpointNamespace }),
        generation,
      });
      return held != null || !(await own(ref, generation));
    }
    const reason = runReason(run.error);
    const ended = await deps.runs.finish(ref, {
      status: reason === 'stopped' ? 'interrupted' : run.status,
      ...(reason && { error: reason }),
      ...(run.conversationId && { conversationId: run.conversationId }),
      ...(run.clearConversationId && { clearConversationId: true }),
      ...(run.onlyStarted && { onlyStarted: true }),
      generation,
    });
    if (ended == null) return !(await own(ref, generation));
    await account(ref, owner, ended.status, ended.revision);
    return true;
  }

  async function close(run: Omit<Settle, 'status' | 'error'>): Promise<boolean> {
    if (!recordOf(run.executionContext) || !run.conversationId || run.jobCreatedAt == null)
      return true;
    const job = await deps.jobs.getJobStore()?.getJob(run.conversationId);
    // Gone, or another generation's: the sweep ends the run. Still running, it was handed on;
    // complete, its turn said how it ended.
    const left = job?.createdAt === run.jobCreatedAt ? LEFT[job.status] : undefined;
    return left == null ? true : settle({ ...run, ...left });
  }

  /** The job of the generation a run was reserved with, while the store still holds it. */
  async function jobOf(run: {
    conversationId?: string;
    jobCreatedAt?: Date;
  }): Promise<{ status: string } | undefined> {
    if (!run.conversationId || run.jobCreatedAt == null) return undefined;
    const job = await deps.jobs.getJobStore()?.getJob(run.conversationId);
    return job != null && job.createdAt === new Date(run.jobCreatedAt).getTime() ? job : undefined;
  }

  async function reconcile(): Promise<number> {
    const { staleMs } = await settings();
    const stranded = await deps.runs.stranded('subscription', new Date(Date.now() - staleMs), 50);
    let finished = 0;
    for (const { ref, run } of stranded) {
      try {
        let status: string = run.status;
        if (run.status === 'started' || run.status === 'requires_action') {
          const job = await jobOf(run);
          if (job?.status === 'running') continue;
          if (job?.status === 'requires_action') {
            // Its generation waits for the owner, and the run waits with it for as long as the
            // job store keeps the generation. A pause that never reached the row is put there.
            if (run.status === 'started' && run.jobCreatedAt != null)
              await deps.runs.pause(ref, { generation: { jobCreatedAt: run.jobCreatedAt } });
            continue;
          }
          // Its own generation is gone or ended without a settle: nothing here knows how the run
          // went, so it is interrupted, which counts neither for nor against the streak. A run
          // that was waiting for its owner when its generation went was not answered in time.
          const written = await deps.runs.finish(ref, {
            status: 'interrupted',
            ...(run.status === 'requires_action' && job == null && { error: APPROVAL_EXPIRED }),
          });
          if (written == null) continue;
          status = written.status;
        }
        // An ended run whose answer was never posted, by this sweep or before a crash, is posted
        // by its accounting; one already claimed posts nothing.
        if (status === 'skipped_cap' && run.manualAdmitted === false) {
          if (!(await accountManualCap(ref as RunRef, run.owner, run.tenantId ?? null))) continue;
        } else {
          await account(ref as RunRef, run.owner, status, run.revision);
        }
        finished++;
      } catch {
        // One row that cannot be finished now is left for the next pass; the rest go on.
      }
    }
    return finished;
  }

  const skipForBalance: SubscriptionHost['skipForBalance'] = async (envelope, context) => {
    const check = deps.isOutOfBalance;
    const { source, occurredAt, payload } = envelope.event;
    const manual = envelope.event.type === MANUAL_SUBSCRIPTION_EVENT;
    if (!check || source.type !== SUBSCRIPTION_SOURCE) return false;
    const ownerId = envelope.principal.userId;
    const tenantId = envelope.principal.tenantId ?? null;
    const ref: RunRef = {
      subject: { kind: 'subscription', id: source.id },
      delivery: { key: context.idempotencyKey, event: { occurredAt } },
    };
    const accountSkip = (revision?: number) =>
      account(ref, ownerId, 'skipped_balance', revision).catch((error: unknown) => {
        logger.warn('[events] balance skip bookkeeping deferred', getSafeErrorMetadata(error));
      });
    const existing = await deps.runs.get(ref, ['status', 'owner', 'revision']);
    if (existing != null && (existing.status !== 'skipped_balance' || existing.owner !== ownerId))
      return false;
    if (existing != null && envelope.mode !== 'continue') {
      if (manual && manualRevision(envelope.run?.metadata) !== existing.revision) return false;
      await accountSkip(existing.revision);
      return true;
    }
    const [subscription, owner] = await Promise.all([
      deps.getSubscription(source.id, ownerId),
      loadOwner({ ownerId, tenantId }),
    ]);
    const verifyRevision = (current: Subscription | null) => {
      if (envelope.mode !== 'continue') return;
      if (current != null && matchesWatchRevision(payload, current.revision)) return;
      throw new AgentTriggerExecutionError(
        'The subscription changed since this event was routed.',
        {
          mode: 'continue',
          certainty: 'definite',
          retryable: false,
          code: 'WATCH_STALE',
          status: 404,
        },
      );
    };
    verifyRevision(subscription);
    if (
      !subscription?.enabled ||
      !owner ||
      subscription.user !== ownerId ||
      (subscription.tenantId ?? null) !== tenantId ||
      subscription.agentId !== envelope.target.agentId
    )
      return false;
    // An event queued before an edit is refused as such where it would start.
    const queuedFor = envelope.mode === 'fire' ? manualRevision(envelope.run?.metadata) : undefined;
    if (!manual && queuedFor != null && queuedFor !== subscription.revision) return false;
    if (existing != null) {
      if (existing.revision !== subscription.revision) return false;
      await accountSkip(existing.revision);
      return true;
    }
    if (!(await check(owner, subscription.agentId))) return false;

    const [connection, allowed] = await Promise.all([
      deps.getConnection(subscription.connection),
      canUseAgent(subscription.agentId, owner),
    ]);
    if (
      !allowed ||
      connection?.status !== 'active' ||
      (deps.usable && !(await deps.usable(connection, owner)))
    )
      return false;

    // Only the out-of-balance write path needs a fresh check after balance and access I/O.
    if (envelope.mode === 'continue') {
      const current = await deps.getSubscription(source.id, ownerId);
      verifyRevision(current);
      if (!current?.enabled) return false;
    }
    if (manual) {
      if (
        envelope.mode !== 'fire' ||
        payload !== undefined ||
        !canRunSubscriptionManually(subscription) ||
        manualRevision(envelope.run?.metadata) !== subscription.revision
      )
        return false;
      const config = await eventConfig();
      if (config?.enabled !== true || config.manualRuns !== true) return false;
      try {
        await checkManualGrant(subscription);
      } catch (error) {
        if (error instanceof RunGrantPolicyError) return false;
        throw error;
      }
    }
    context.signal?.throwIfAborted();
    const reply = !manual && deps.reply && replyTarget(payload);
    const written = await deps.runs.skip(ref, {
      user: ownerId as never,
      ...(tenantId != null && { tenantId }),
      ...(envelope.mode === 'continue' && { conversationId: envelope.target.conversationId }),
      configRevision: subscription.revision,
      status: 'skipped_balance',
      ...(reply && { reply }),
    });
    if (written == null) return false; // Another outcome already owns this delivery.
    if ('conflict' in written) throw new Error('Subscription run store is not ready');
    if (envelope.mode === 'continue' && written.revision !== subscription.revision) return false;
    await accountSkip(written.revision);
    return true;
  };

  return {
    checkManualGrant,
    fenceGeneration,
    skipForBalance,
    giveUp,
    restoreEventProject: (job) => restoreEventProject(job, verification),
    service,
    grantStates,
    renewGrants,
    execution,
    ...(preflight && { preflight }),
    settle,
    takeAnswer,
    close,
    reconcile,
    bounds: async () => {
      const config = await eventConfig();
      return {
        ...runSettings(config),
        manualRuns: config?.enabled === true && config.manualRuns === true,
      };
    },
    async resolve(input) {
      const subscriptionId = named(input);
      if (subscriptionId == null) return;
      const { req, context, executionContext, approvedToolCalls } = input;
      const source = executionContext?.source;
      const agentId = executionContext?.agentId;
      const user = req.user;
      // A run that names a subscription is under it or does not start: a request with no
      // owner, no agent, or nowhere to hold the check is not a reason to run unrestricted.
      if (source?.type !== 'trigger' || !user || !agentId || !context)
        throw refusal('binding_mismatch', { subscriptionId, agentId });
      const identity: SubscriptionIdentity = {
        subscriptionId,
        ownerId: user.id,
        tenantId: user.tenantId ?? null,
        agentId,
        invocationMode: 'delegated',
      };
      const ref = recordOf(executionContext);
      const original = source.origin?.delivery ?? source.delivery;
      const manual = original?.event.type === MANUAL_SUBSCRIPTION_EVENT;
      const freshManual = manual && !source.resumed && !source.origin;
      /** Which of a run's turns this is, as its refusal is logged. */
      const turn = turnOf(source);
      /**
       * Refuses the turn, in the subscription's own words. A delivery's own turn leaves a row
       * that says why, where there is a subscription of this owner to file it under: one that
       * is gone, or whose owner is, has nobody to show it to.
       */
      const refuse = async (
        reason: RunRefusalCode,
        subscription?: Subscription | null,
      ): Promise<never> => {
        if (ref && subscription && ((!manual && !source.resumed) || (freshManual && source.manual)))
          await decline(ref, subscription, reason, req, manual);
        throw refusal(reason, identity, turn);
      };
      /** The subscription and its owner, while the subscription is live; refused otherwise. */
      const admit = async () => {
        const [subscription, owner] = await Promise.all([
          deps.getSubscription(subscriptionId, user.id),
          loadOwner(identity),
        ]);
        if (
          !subscription ||
          !owner ||
          subscription.user !== owner.id ||
          (subscription.tenantId ?? null) !== identity.tenantId
        )
          return refuse('binding_mismatch');
        if (subscription.agentId !== agentId || !subscription.enabled)
          return refuse('binding_mismatch', subscription);
        const event = req.body?.agentEvent;
        if (
          ref != null &&
          !source.resumed &&
          isTriggered(req) &&
          event != null &&
          typeof event === 'object' &&
          !matchesWatchRevision('detail' in event ? event.detail : undefined, subscription.revision)
        )
          return refuse('changed', subscription);
        const fire = req.body?.agentTrigger;
        const metadata =
          fire != null && typeof fire === 'object' && 'metadata' in fire
            ? fire.metadata
            : undefined;
        if (
          ref != null &&
          !source.resumed &&
          isTriggered(req) &&
          metadata != null &&
          typeof metadata === 'object' &&
          'watchRecovery' in metadata &&
          metadata.watchRecovery === true &&
          manualRevision(metadata) !== subscription.revision
        )
          return refuse('changed', subscription);
        // An event waits under the settings it was queued for. A permission the owner renewed
        // for the edited ones was never given to it. An older server queued no revision.
        const queuedFor = manualRevision(metadata);
        if (
          ref != null &&
          !manual &&
          !source.resumed &&
          isTriggered(req) &&
          queuedFor != null &&
          queuedFor !== subscription.revision
        )
          return refuse('changed', subscription);
        if (freshManual) {
          if (
            !source.manual ||
            ref == null ||
            !canRunSubscriptionManually(subscription) ||
            fire == null ||
            typeof fire !== 'object' ||
            'detail' in fire ||
            manualRevision(metadata) !== subscription.revision
          )
            return refuse('binding_mismatch');
        }
        // Whether the connection is shared with the owner is asked as soon as it is read,
        // beside whether they may run the agent, so neither waits on the other.
        const [[connection, shared], allowed] = await Promise.all([
          deps.getConnection(subscription.connection).then(async (found) => {
            const usable = found != null && deps.usable ? await deps.usable(found, owner) : true;
            return [found, usable] as const;
          }),
          canUseAgent(agentId, owner),
        ]);
        if (connection?.status !== 'active') return refuse('provider_missing', subscription);
        if (!allowed) return refuse('rbac_denied', subscription);
        // The owner may run the agent, but the connection the event came through has to be
        // shared with them too: otherwise its events reach someone it was never shared with.
        if (!shared) return refuse('rbac_denied', subscription);
        if (manual && !freshManual) {
          if (original?.key == null || !canRunSubscriptionManually(subscription))
            return refuse('binding_mismatch');
          const row = await deps.runs.get(
            { subject: { kind: 'subscription', id: subscriptionId }, delivery: original },
            ['revision', 'reply'],
          );
          if (row?.revision !== subscription.revision || row.reply != null)
            return refuse('binding_mismatch');
        }
        if (
          !manual &&
          (source.resumed || source.origin) &&
          !(await continues(identity, subscription, original))
        )
          return refuse('binding_mismatch');
        if (ref != null && !source.resumed) {
          const reason = await admitEventProject(
            req,
            owner,
            subscription,
            identity,
            deps.projects && {
              ...deps.projects,
              ...verification,
            },
          );
          if (reason != null) return refuse(reason, subscription);
        }
        return { subscription, owner, connection };
      };
      const { subscription, owner, connection } = await admit().catch(async (error: unknown) => {
        // The run a resume would continue does not wait on a subscription that is not live.
        if (ref && source.resumed && error instanceof RunGrantPolicyError)
          await halt(ref, user.id, req, error.failure.reason);
        throw error;
      });
      // A delivery's first turn is put on record, and a resume moves its paused run back; a
      // turn that reports earlier work belongs to a run that already ended.
      let instructions: string | undefined;
      if (ref != null && !manual) {
        const reply = source.resumed
          ? await resume(ref, req, agentId)
          : await start(ref, subscription, owner, req, connection);
        if (reply != null) instructions = replyInstructions(reply, connection);
      }
      const toolless = await bare(req, subscription, original);
      return {
        identity,
        context,
        stage: source.resumed ? 'resume' : 'invoke',
        // With a grant or with none, the run is put under the subscription or does not start.
        require: manual ? 'grant' : 'run',
        agentId,
        ...(manual &&
          ref != null && {
            admit: async () => {
              if (source.resumed) {
                await resume(ref, req, agentId);
                return;
              }
              const binding = grantExecution(context)?.admission;
              if (!binding) throw refusal('binding_mismatch', identity);
              await startManual(ref, subscription, req, binding, input.signal);
            },
          }),
        options: {
          ...(manual && { requiredConfigRevision: subscription.revision }),
          ...(instructions != null && { instructions }),
          ...(ref != null &&
            !source.resumed &&
            subscription.codeWorkspaces != null && {
              workspaceDefaults: {
                revision: subscription.revision,
                selections: subscription.codeWorkspaces,
              },
            }),
          // A turn that reports earlier work is addressed to the agent that began it.
          ...(source.origin && { completion: true }),
          // Going without is then what the person chose, and nothing to put on record.
          ...(toolless ? { bare: true } : ref != null && { withheld: withholding(ref) }),
          // Only a resumed run can carry approvals: a fresh delivery has asked nobody yet.
          ...(source.resumed && { approvedToolCalls }),
        },
      };
    },
  };
}

/** Only an authenticated subscription trigger may invoke the pre-create gate. */
export function subscriptionGenerationFence(
  req: SubscriptionInput['req'],
  context: ExecutionContext | undefined,
  conversationId: string,
  getHost: () => Pick<SubscriptionHost, 'fenceGeneration'>,
): Promise<GenerationFence | undefined> | undefined {
  const source = context?.source;
  if (
    !isTriggered(req) ||
    source?.type !== 'trigger' ||
    source.subject?.kind !== 'subscription' ||
    source.origin != null
  )
    return;
  return getHost().fenceGeneration(req, context, conversationId);
}
