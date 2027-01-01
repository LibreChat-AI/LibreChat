import { createHash, randomUUID } from 'node:crypto';
import { logger, heldUntil, FixedScheduleConflict } from '@librechat/data-schemas';
import { isCronCadence, isOnceCadence, ONCE_MAX_DAYS } from 'librechat-data-provider';
import type {
  TCreateSchedule,
  TUpdateSchedule,
  TScheduleCadence,
  TScheduleOrigin,
  ScheduleMCPOutcome,
  ScheduledMCPIdentity,
  ScheduleAuthorization,
  ScheduledMCPEnrollment,
  ToolNeeds,
} from 'librechat-data-provider';
import type { ScheduleMethods, StoredCadence, ISchedule } from '@librechat/data-schemas';
import type { ScheduleUserContext, ScheduleMCPPreflight, ScheduleLimits } from './types';
import type { GrantOfferOptions } from '~/agents/authority/service';
import type { PendingGrant } from '~/agents/authority/contract';
import type { ServerRequest } from '~/types';
import {
  hasEnd,
  onceAt,
  nextRunOf,
  storeCadence,
  isValidTimezone,
  isValidCronExpression,
  cadenceIntervalMinutes,
} from './cadence';
import { mcpRefusalStatus } from '~/agents/authority/readiness';
import { PreflightError } from '~/agents/authority/preflight';
import { RunGrantError } from '~/agents/authority/service';
import { resolveScheduleProjectId } from './types';

/** What writing a schedule needs, whoever asks for it. */
export interface ScheduleWriteDeps {
  preflightMCP: ScheduleMCPPreflight;
  methods: ScheduleMethods;
  getLimits: (user?: ScheduleUserContext) => Promise<ScheduleLimits>;
  /** Agent existence + VIEW access for the requesting user. */
  canViewAgent: (agentId: string, req: Pick<ServerRequest, 'user'>) => Promise<boolean>;
  /**
   * The grant for a schedule about to be created, from its owner's choice. Throws a
   * `RunGrantError` when the choice does not fit what can be offered. Absent, a
   * schedule cannot be authorized as it is created.
   */
  grant?: (
    identity: ScheduledMCPIdentity,
    choice: ScheduleAuthorization,
    options: GrantOfferOptions & { revision?: number },
  ) => Promise<ScheduledMCPEnrollment>;
  /** Whether the requesting user may open this chat project: their own, or one shared
   *  with them. */
  canUseProject: (projectId: string, user: ScheduleUserContext) => Promise<boolean>;
  /** Filters to file ids owned by the user. */
  filterOwnedFileIds: (fileIds: string[], userId: string) => Promise<string[]>;
  /** Extends a bounded renewable upload hold on attached files so they survive to the
   *  first fire, which consumes them permanently; a schedule that dies first lets the
   *  hold lapse instead of retaining the upload forever. Throws when any file is gone. */
  markFilesUsed: (fileIds: string[], userId: string) => Promise<void>;
  /** Whether this user's account deletion has begun. Fail-closed (unknown == true). */
  isUserDeleting: (userId: string) => Promise<boolean>;
  /** Whether this owner's runs need a stored sign-in they do not have, as each fire checks. */
  isSignInRequired?: (userId: string, needed: boolean) => Promise<boolean>;
}

/** Why a write was refused, for a caller that has to tell the reasons apart. */
export type RefusalCode =
  | 'aborted'
  | 'disabled'
  | 'account_deleting'
  | 'invalid_timezone'
  | 'invalid_cron'
  | 'interval_too_short'
  | 'time_passed'
  | 'start_after_end'
  | 'max_runs_used'
  | 'too_far_ahead'
  | 'agent_not_accessible'
  | 'files_not_found'
  | 'project_pinned'
  | 'project_required'
  | 'project_not_found'
  | 'limit_reached'
  | 'chat_limit_reached'
  | 'request_reused'
  | 'gone'
  | 'fixed_schedule_disabled'
  | 'fixed_schedule_target_unavailable'
  | 'sign_in_required'
  | 'unavailable'
  | PreflightError['code']
  | RunGrantError['code'];

/** A refused write: its reason, and the answer the schedule routes give for it. */
export interface Refusal {
  status: number;
  code: RefusalCode;
  body: { error?: string; code?: string; skipped?: string; mcp?: ScheduleMCPOutcome[] };
}

export type WriteResult<T> = { ok: true; value: T } | { ok: false; error: Refusal };

export interface CreatedSchedule {
  schedule: ISchedule;
  limits: ScheduleLimits;
  /** An earlier attempt with the same key made it. */
  replayed: boolean;
}

export function refuse(status: number, code: RefusalCode, body: Refusal['body']): Refusal {
  return { status, code, body };
}

function refused(
  status: number,
  code: RefusalCode,
  body: Refusal['body'],
): { ok: false; error: Refusal } {
  return { ok: false, error: refuse(status, code, body) };
}

/** The caller went away: there is nobody to answer, and nothing was written. */
export const ABORTED: Refusal = refuse(499, 'aborted', {});
export const FILES_NOT_KEPT: Refusal = refuse(500, 'unavailable', {
  error: 'Failed to retain schedule attachments',
});
/** The moment of a one-time schedule is already behind, or no run is left before the end. */
export const TIME_PASSED: Refusal = refuse(400, 'time_passed', {
  error: 'The schedule has no run left: its time has passed',
  code: 'time_passed',
});
export const START_AFTER_END: Refusal = refuse(400, 'start_after_end', {
  error: 'The schedule starts after it ends',
  code: 'start_after_end',
});
/** Every run the schedule may have has started, so it needs more of them to go on. */
export const MAX_RUNS_USED: Refusal = refuse(400, 'max_runs_used', {
  error: 'The schedule has already had that many runs',
  code: 'max_runs_used',
});
const TOO_FAR_AHEAD = refuse(400, 'too_far_ahead', {
  error: `A schedule that runs once can be at most ${ONCE_MAX_DAYS} days ahead`,
  code: 'too_far_ahead',
});
const ACCOUNT_DELETING = refused(410, 'account_deleting', {
  error: 'This account is being deleted',
});
const GONE = refused(410, 'gone', { error: 'Schedule no longer exists' });
const CREATE_FAILED = refused(500, 'unavailable', {
  error: 'Failed to create schedule. Please retry.',
});
export const limitReached = (limits: ScheduleLimits): Refusal =>
  refuse(400, 'limit_reached', {
    error: `Schedule limit reached (${limits.maxPerUser}). Delete a schedule to add another.`,
  });

const chatLimitReached = (max: number): Refusal =>
  refuse(400, 'chat_limit_reached', {
    error: `A chat may have ${max} unfinished schedules here`,
    code: 'chat_limit_reached',
  });

/** The owner's choice no longer fits what can be offered, or never did. Nothing is written. */
export function refuseConsent(error: RunGrantError): Refusal {
  return refuse(error.code === 'consent_forbidden' ? 403 : 409, error.code, {
    error: 'Schedule authorization was not accepted',
    code: error.code,
  });
}

export function requestUser(req: Pick<ServerRequest, 'user'>): {
  id: string;
  tenantId?: string;
  role?: string;
} {
  const user = req.user as { id: string; tenantId?: string; role?: string };
  return { id: user.id, tenantId: user.tenantId, role: user.role };
}

/**
 * Rolls back a create that raced past the account-deletion cascade. Hard-deletes only
 * the exact unarmed, unedited revision this attempt inserted: a concurrent same-key
 * replay can have ARMED the row — and the engine can have CLAIMED it — before the
 * post-insert barrier re-check ran, and hard deletion there would bypass run
 * quiescence and erase evidence out from under a live fire. Anything past that
 * revision is soft-deleted instead, which makes it non-claimable at once and hands it
 * to the ordinary drain-then-erase teardown. Returns false only when BOTH fail, which
 * the caller must surface rather than answering a clean 410.
 */
async function compensateLateCreate(
  deps: ScheduleWriteDeps,
  id: string,
  userId: string,
  expectedConfigRevision: number,
): Promise<boolean> {
  const rolled = await deps.methods
    .deleteUnarmedSchedule(id, userId, expectedConfigRevision)
    .catch((err) => {
      logger.error(`[schedules] compensating delete failed for late create ${id}`, err);
      return null;
    });
  // 'draining' is compensated too: the row is soft-claimed (hidden, unclaimable) and
  // the ordinary erase-on-settle / sweep teardown finishes it once its live manual
  // run — the reason it could not erase immediately — settles.
  if (rolled === 'deleted' || rolled === 'missing' || rolled === 'draining') {
    return true;
  }
  const marked = await deps.methods.markScheduleDeleting(id, userId).catch((err) => {
    logger.error(`[schedules] compensating soft-delete failed for late create ${id}`, err);
    return null;
  });
  return marked != null;
}

type Bounds = Pick<ISchedule, 'startsAt' | 'endsAt' | 'maxRuns'>;

/** The start, end and number of runs a schedule is stored with. One that runs once has none. */
export function readBounds(
  cadence: StoredCadence,
  { startsAt, endsAt, maxRuns }: Pick<TUpdateSchedule, 'startsAt' | 'endsAt' | 'maxRuns'>,
  kept: Bounds = {},
): Bounds {
  if (onceAt(cadence) != null) return {};
  const read = (value: string | null | undefined, stored?: Date) => {
    if (value === undefined) return stored;
    return value === null ? undefined : new Date(value);
  };
  return {
    startsAt: read(startsAt, kept.startsAt),
    endsAt: read(endsAt, kept.endsAt),
    maxRuns: maxRuns === undefined ? kept.maxRuns : (maxRuns ?? undefined),
  };
}

/** Whether the start leaves no time before the end. */
export function startsTooLate({ startsAt, endsAt }: Bounds): boolean {
  return startsAt != null && endsAt != null && startsAt >= endsAt;
}

/** Bounded attempts to extend the upload hold on a schedule's attachments. */
const FILE_RETAIN_ATTEMPTS = 3;
const DAY_MS = 24 * 60 * 60_000;

function digestCadence(cadence: TScheduleCadence): Record<string, unknown> {
  if (isOnceCadence(cadence)) return { frequency: cadence.frequency, at: cadence.at };
  if (isCronCadence(cadence)) {
    return { frequency: cadence.frequency, expression: cadence.expression };
  }
  const { frequency, hour, minute, daysOfWeek } = cadence;
  return { frequency, hour, minute, daysOfWeek: daysOfWeek ?? null };
}

/**
 * Digest of a create payload's FULL intent, stamped on the row at insert and never
 * edited. Replay matching compares this immutable record instead of mutable schedule
 * state, so a PATCH (or a policy auto-disable flipping `enabled`) landing between the
 * first attempt and its retry cannot make a genuine replay read as key reuse.
 */
export function computeCreateDigest(payload: TCreateSchedule): string {
  const canonical = JSON.stringify({
    name: payload.name,
    prompt: payload.prompt,
    agent_id: payload.agent_id,
    timezone: payload.timezone,
    target: payload.target,
    ...(payload.targetConversationId != null && {
      targetConversationId: payload.targetConversationId,
    }),
    enabled: payload.enabled,
    // A structured cadence keeps EXACTLY the shape it hashed under before cron
    // existed. Adding `expression: null` to it would change the canonical JSON, and
    // with it the digest, for every schedule already out there: a create that
    // committed before a deploy and lost its response would then retry against a
    // digest that no longer matches and be refused as key reuse.
    cadence: digestCadence(payload.cadence),
    file_ids: payload.file_ids ?? null,
    ...(payload.endsAt !== undefined && { endsAt: payload.endsAt }),
    ...(payload.startsAt !== undefined && { startsAt: payload.startsAt }),
    ...(payload.maxRuns !== undefined && { maxRuns: payload.maxRuns }),
    // `!== undefined`, NOT `!= null`: an OMITTED field still digests byte-identically
    // to a payload from before project scope existed, so an in-flight create retried
    // across the upgrade matches its own row — but an explicit `null` is a different
    // INTENT (clear the scope) and must digest differently. Collapsing the two let a
    // request reuse a pinned create's key with `chatProjectId: null` and receive 201
    // for the pinned row, i.e. success for the opposite of what it asked. A pre-scope
    // client never sent the field at all, so nothing legacy can carry an explicit null.
    ...(payload.chatProjectId !== undefined && { chatProjectId: payload.chatProjectId }),
    // Omitted unless sent, for the same reason: a create from before the option existed
    // must still match its own row.
    ...(payload.mcpStrict !== undefined && { mcpStrict: payload.mcpStrict }),
    ...(payload.codeWorkspaces !== undefined && { codeWorkspaces: payload.codeWorkspaces }),
    // Likewise omitted unless sent: what the owner allowed is part of what they asked for.
    ...(payload.authorization !== undefined && { authorization: payload.authorization }),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function sameList<T>(left: T[] | undefined, right: T[] | undefined): boolean {
  if (left == null || right == null) {
    return (left?.length ?? 0) === (right?.length ?? 0);
  }
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Compares the fields that belong to the payload's cadence kind. A cron row has no
 * hour or minute and a structured row has no expression, so comparing all of them
 * unconditionally would read two identical cron rows as different (undefined vs
 * undefined is fine, but a structured row's populated hour against a cron row's
 * missing one is not) and resurface the duplicate this matching exists to prevent.
 */
function sameCadenceShape(
  existing: ISchedule['cadence'] | undefined,
  payload: TScheduleCadence,
): boolean {
  if (existing == null) {
    return false;
  }
  // Only rows from before the digest are compared this way, and none of them runs once.
  if (isOnceCadence(payload)) {
    return false;
  }
  if (isCronCadence(payload)) {
    return existing.frequency === 'cron' && existing.expression === payload.expression;
  }
  return (
    existing.frequency !== 'cron' &&
    existing.hour === payload.hour &&
    existing.minute === payload.minute &&
    sameList(existing.daysOfWeek, payload.daysOfWeek)
  );
}

/**
 * Legacy replay matching for rows stamped before `clientRequestDigest` existed.
 * Deliberately omits `enabled` — a policy auto-disable mutates it, and this
 * comparison exists precisely because mutable state makes a poor replay record.
 */
function matchesCreatedSchedule(existing: ISchedule, payload: TCreateSchedule): boolean {
  return (
    existing.name === payload.name &&
    existing.prompt === payload.prompt &&
    existing.agent_id === payload.agent_id &&
    existing.timezone === payload.timezone &&
    existing.target === payload.target &&
    (existing.targetConversationId ?? undefined) === payload.targetConversationId &&
    existing.cadence?.frequency === payload.cadence.frequency &&
    sameCadenceShape(existing.cadence, payload.cadence) &&
    sameList(existing.file_ids, payload.file_ids) &&
    // Only when the payload names one: an operator pin is written to the row without
    // the client ever sending it, and a legacy row predates project scope entirely.
    (payload.chatProjectId === undefined ||
      (existing.chatProjectId ?? null) === (payload.chatProjectId ?? null))
  );
}

/** Whether an existing row is the schedule this create attempt is asking for: the
 *  immutable digest when the row carries one, the legacy field comparison otherwise. */
function matchesCreateIntent(
  existing: ISchedule,
  payload: TCreateSchedule,
  digest: string,
): boolean {
  if (existing.clientRequestDigest != null) {
    return existing.clientRequestDigest === digest;
  }
  return matchesCreatedSchedule(existing, payload);
}

/** The chat an agent makes a schedule from, and how many unfinished ones it may have there. */
export interface ScheduleSource extends TScheduleOrigin {
  maxPerChat: number;
  needs?: ToolNeeds;
  /** The person chose no tools for its runs. */
  toolless?: boolean;
}

export interface ScheduleWriter {
  canCreateFixed: (limits: ScheduleLimits) => Promise<boolean>;
  checkTiming: (
    cadence: TScheduleCadence,
    timezone: string,
    limits: ScheduleLimits,
  ) => Refusal | null;
  checkMCP: (
    agentId: string,
    user: ScheduleUserContext,
    signal: AbortSignal,
    limits: ScheduleLimits,
    scheduleId: string,
    grant?: PendingGrant,
    strict?: boolean,
  ) => Promise<Refusal | null>;
  checkPayload: (
    req: Pick<ServerRequest, 'user'>,
    payload: TCreateSchedule | TUpdateSchedule,
    limits: ScheduleLimits,
    storedTimezone?: string,
  ) => Promise<Refusal | null>;
  resolveProject: (
    user: ScheduleUserContext,
    limits: ScheduleLimits,
    requested: string | null | undefined,
    stored?: string,
    options?: { enforceRequirement?: boolean },
  ) => Promise<WriteResult<string | undefined>>;
  retainFiles: (fileIds: string[], userId: string) => Promise<boolean>;
  create: (
    req: Pick<ServerRequest, 'user'>,
    payload: TCreateSchedule,
    signal: AbortSignal,
    source?: ScheduleSource,
  ) => Promise<WriteResult<CreatedSchedule>>;
}

/** The rules every schedule write follows, apart from how the answer is sent. */
export function createScheduleWriter(deps: ScheduleWriteDeps): ScheduleWriter {
  async function canCreateFixed(limits: ScheduleLimits): Promise<boolean> {
    if (!limits.enabled || limits.fixed !== true || limits.fixedDispatch !== true) return false;
    const deployment = await deps.getLimits();
    return deployment.enabled && deployment.fixedDispatch === true;
  }

  /**
   * The interval floor, which is policy AT THIS MOMENT rather than a property of the
   * payload. Applied only once a create is known to be a genuinely new row: an admin
   * raising the floor between a create committing and its lost response being retried
   * must not turn that retry into a 400 for a schedule that already exists.
   *
   * One run at one moment has no interval, but a limit of its own: `ONCE_MAX_DAYS`.
   */
  function checkTiming(
    cadence: TScheduleCadence,
    timezone: string,
    limits: ScheduleLimits,
  ): Refusal | null {
    if (isOnceCadence(cadence)) {
      const ahead = new Date(cadence.at).getTime() - Date.now();
      return ahead > ONCE_MAX_DAYS * DAY_MS ? TOO_FAR_AHEAD : null;
    }
    if (cadenceIntervalMinutes(cadence, timezone) >= limits.minIntervalMinutes) {
      return null;
    }
    return refuse(400, 'interval_too_short', {
      error: `Schedule interval must be at least ${limits.minIntervalMinutes} minutes`,
    });
  }

  /**
   * Whether a server turned the check down for want of the owner's stored sign-in. A failure
   * with a reason has its own way out, and an unanswered lookup keeps the servers' own.
   */
  async function needsSignIn({ outcomes }: PreflightError, userId: string): Promise<boolean> {
    const refused = outcomes.some(
      ({ status, reason }) => status === 'mcp_reauth_required' && reason == null,
    );
    if (!refused || !deps.isSignInRequired) return false;
    const needed = outcomes.some(({ signedOut }) => signedOut === true);
    return deps.isSignInRequired(userId, needed).catch(() => false);
  }

  async function checkMCP(
    agentId: string,
    user: ScheduleUserContext,
    signal: AbortSignal,
    limits: ScheduleLimits,
    scheduleId: string,
    /** The grant that will be written with this schedule. */
    grant?: PendingGrant,
    /**
     * The schedule runs only while every server is ready (`mcpStrict`). Otherwise a server
     * that is not ready does not refuse the write: each run is started without it.
     */
    strict = false,
  ): Promise<Refusal | null> {
    try {
      await deps.preflightMCP(agentId, user, {
        scheduleId,
        stage: 'activation',
        signal,
        concurrency: limits.mcpPreflightConcurrency,
        deadlineMs: Date.now() + limits.mcpPreflightTimeoutMs,
        ...(grant && { grant }),
      });
      return null;
    } catch (error) {
      if (signal.aborted) return ABORTED;
      // With no outcome there is no server to leave out: the owner could not be resolved.
      if (error instanceof PreflightError && !strict && error.outcomes.length > 0) return null;
      if (error instanceof PreflightError) {
        const signIn = await needsSignIn(error, user.id);
        if (signal.aborted) return ABORTED;
        return refuse(mcpRefusalStatus(error.code), signIn ? 'sign_in_required' : error.code, {
          code: error.code,
          error: error.message,
          // As Run Now answers it: reconnecting the servers would not give the run a sign-in.
          ...(signIn ? { skipped: 'sign_in_required' } : { mcp: error.outcomes }),
        });
      }
      return refuse(503, 'mcp_unavailable', {
        code: 'mcp_unavailable',
        error: 'MCP preflight unavailable',
      });
    }
  }

  /**
   * Wellformedness only: is this payload storable at all. Anything that depends on
   * CURRENT policy, like the interval floor, is deliberately not here, because this
   * runs before an idempotent create can resolve its existing row and a policy change
   * would then refuse a retry of a schedule that already committed.
   *
   * `storedTimezone` is the row's own, for a PATCH that edits the cadence and leaves
   * the timezone alone. Without it the cron below was validated against `undefined`,
   * i.e. UTC, while the schedule actually runs in its stored zone.
   */
  async function checkPayload(
    req: Pick<ServerRequest, 'user'>,
    payload: TCreateSchedule | TUpdateSchedule,
    limits: ScheduleLimits,
    storedTimezone?: string,
  ): Promise<Refusal | null> {
    if (payload.timezone != null && !isValidTimezone(payload.timezone)) {
      return refuse(400, 'invalid_timezone', { error: 'Invalid IANA timezone' });
    }
    const timezone = payload.timezone ?? storedTimezone;
    // Rejected here rather than left to `nextRunOf` returning null, which the
    // engine reads as an unreadable cadence and disables, giving the user a saved
    // schedule that never fires.
    if (
      payload.cadence != null &&
      isCronCadence(payload.cadence) &&
      !isValidCronExpression(payload.cadence.expression, timezone)
    ) {
      return refuse(400, 'invalid_cron', { error: 'Invalid cron expression' });
    }

    if (payload.agent_id != null && !(await deps.canViewAgent(payload.agent_id, req))) {
      return refuse(400, 'agent_not_accessible', { error: 'Agent not found or not accessible' });
    }
    if (payload.file_ids != null && payload.file_ids.length > 0) {
      const owned = await deps.filterOwnedFileIds(payload.file_ids, requestUser(req).id);
      if (owned.length !== payload.file_ids.length) {
        return refuse(400, 'files_not_found', {
          error: 'One or more attached files were not found',
        });
      }
    }
    return null;
  }

  /**
   * The destination project a write commits, or why it is refused. `undefined` is a real value: an unscoped create,
   * or an update that explicitly cleared the scope.
   *
   * Deliberately resolved from the SAME {@link resolveScheduleProjectId} the fire path
   * uses, so a schedule this handler accepts is one the next fire also accepts —
   * the create/fire precheck symmetry `resolveAgentFireAccess` already establishes
   * for agents.
   */
  async function resolveProject(
    user: ScheduleUserContext,
    limits: ScheduleLimits,
    requested: string | null | undefined,
    stored?: string,
    /** Lets a DISABLING edit skip the requirement while still refusing a destination
     *  that disagrees with a pin — the two rules are independent, and folding them
     *  together let an explicit clear slip past the pin check entirely. */
    options?: { enforceRequirement?: boolean },
  ): Promise<WriteResult<string | undefined>> {
    // A pin is the ONLY destination. An OMITTED field takes it silently (the client has
    // no choice to make), but anything explicit that disagrees is refused rather than
    // quietly rewritten — including `null`, which the payload contract defines as
    // clearing the scope. Answering 201/200 to an explicit clear while filing the
    // schedule under the pin reports success for the opposite of what was asked.
    if (limits.projectId != null && requested !== undefined && requested !== limits.projectId) {
      return refused(400, 'project_pinned', {
        error: 'Scheduled chats are pinned to a specific project',
      });
    }
    const chatProjectId = resolveScheduleProjectId(
      limits,
      requested === undefined ? stored : requested,
    );
    if (chatProjectId == null) {
      if (limits.requireProject && options?.enforceRequirement !== false) {
        return refused(400, 'project_required', {
          error: 'Scheduled chats must be assigned to a project',
        });
      }
      return { ok: true, value: undefined };
    }
    // Re-checked even when it only came from storage: the hold is bounded by the
    // project's lifetime, not by whether this request touched the field, and an
    // edit that leaves a schedule pointing at a deleted project would otherwise
    // succeed and then be auto-disabled by its very next fire.
    if (!(await deps.canUseProject(chatProjectId, user))) {
      return refused(400, 'project_not_found', {
        error:
          limits.projectId != null
            ? 'The configured schedules project was not found'
            : 'Project not found',
      });
    }
    return { ok: true, value: chatProjectId };
  }

  /**
   * Extends the bounded upload hold on attached files (so they survive to the first
   * fire, which consumes them permanently), with bounded retry. Returns false when it
   * exhausts retries — the caller then compensates (roll back the create / revert the
   * edit) so a persisted schedule never references files the upload sweep is about to
   * reap.
   */
  async function retainFiles(fileIds: string[], userId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= FILE_RETAIN_ATTEMPTS; attempt++) {
      try {
        await deps.markFilesUsed(fileIds, userId);
        return true;
      } catch (err) {
        logger.error(
          `[schedules] attachment retention failed (attempt ${attempt}/${FILE_RETAIN_ATTEMPTS}):`,
          err,
        );
      }
    }
    return false;
  }

  /**
   * Creates one schedule for the requesting user. The one place a schedule is made, whoever
   * asks: the Automations panel through its route, or an agent through its tool.
   */
  async function create(
    req: Pick<ServerRequest, 'user'>,
    payload: TCreateSchedule,
    signal: AbortSignal,
    /** Set for one that an agent makes. Never part of a payload, which a client writes. */
    source?: ScheduleSource,
  ): Promise<WriteResult<CreatedSchedule>> {
    const user = requestUser(req);
    if (await deps.isUserDeleting(user.id)) return ACCOUNT_DELETING;
    const limits = await deps.getLimits(user);
    if (!limits.enabled) {
      return refused(403, 'disabled', { error: 'Scheduled chats are disabled' });
    }
    const invalid = await checkPayload(req, payload, limits);
    if (invalid) return { ok: false, error: invalid };
    // Digested from the CLIENT's payload, never from the policy-resolved destination:
    // the digest records one create INTENT, and today's policy is not part of that
    // intent. Resolving first made an operator's pin change (or a deleted project)
    // re-digest a genuine retry into a mismatch.
    const digest = computeCreateDigest(payload);

    /**
     * Answers a retry with the row its FIRST attempt committed — an ESTABLISHED
     * schedule this attempt must never reshape. Re-drives only the arm (guarded:
     * only-if-still-unarmed, jitter derived from the EXISTING row's id, no claim-token
     * rotation or revision bump, so an active run is never fenced off), and never
     * compensates: rollback belongs exclusively to the attempt that inserted a row.
     */
    const replay = async (existing: ISchedule): Promise<WriteResult<CreatedSchedule>> => {
      // A key identifies one create INTENT. Reusing it for different content is a
      // client bug, and silently returning the first row would hide it behind a 201
      // describing a schedule the caller did not ask for — so say so instead.
      if (!matchesCreateIntent(existing, payload, digest)) {
        return refused(409, 'request_reused', {
          error: 'clientRequestId was already used to create a different schedule',
        });
      }
      // The key stays claimed while its row drains (the unique index spans deleting
      // rows), so a retry of a create whose schedule was since deleted resolves here.
      if (existing.deleting === true) {
        return GONE;
      }
      if (await deps.isUserDeleting(user.id)) return ACCOUNT_DELETING;
      if (existing.enabled && existing.nextRunAt == null) {
        const next = nextRunOf(existing);
        if (next != null) {
          try {
            await deps.methods.armSchedule(existing.id, next);
          } catch (armError) {
            logger.error(`[schedules] replay arming failed for ${existing.id}`, armError);
            return CREATE_FAILED;
          }
        }
      }
      const fresh = await deps.methods.getScheduleById(existing.id, user.id);
      if (fresh == null) {
        return GONE;
      }
      logger.info(`[schedules] create retry resolved to ${existing.id} for user ${user.id}`);
      return { ok: true, value: { schedule: fresh, limits, replayed: true } };
    };

    // Resolve a retry BEFORE the capacity pre-check: a retry whose first attempt
    // already occupies the final slot is a replay of THAT row, not a request for a
    // new one — refusing it as over-limit would deny the client the very row it is
    // trying to confirm.
    const replayed = await deps.methods.getScheduleByClientRequestId(
      user.id,
      payload.clientRequestId,
    );
    if (signal.aborted) return { ok: false, error: ABORTED };
    if (replayed != null) {
      return replay(replayed);
    }
    if (payload.target === 'fixed' && !(await canCreateFixed(limits))) {
      return refused(403, 'fixed_schedule_disabled', { code: 'fixed_schedule_disabled' });
    }
    const id = `sched_${randomUUID()}`;
    const { authorization, ...fields } = payload;
    /**
     * Where consent is on, a schedule is authorized as it is created: the grant is written
     * in the same insert. One created without a choice needs authorization from the start,
     * so none of its tools runs until its owner confirms.
     */
    if (
      fields.codeWorkspaces != null &&
      (limits.mcpConsent?.enabled !== true || authorization == null || deps.grant == null)
    ) {
      return { ok: false, error: refuseConsent(new RunGrantError('consent_invalid')) };
    }
    // What a person chose on a card is kept to, or nothing is made.
    if (source && (source.toolless || authorization) && limits.mcpConsent?.enabled !== true) {
      return { ok: false, error: refuseConsent(new RunGrantError('consent_unavailable')) };
    }
    let consent: Pick<ISchedule, 'mcpConsent' | 'mcpConsentRequired'> = {};
    if (limits.mcpConsent?.enabled === true) {
      if (authorization == null || deps.grant == null) {
        consent = { mcpConsentRequired: true };
      } else {
        try {
          consent = {
            mcpConsent: await deps.grant(
              {
                scheduleId: id,
                ownerId: user.id,
                tenantId: user.tenantId ?? null,
                agentId: fields.agent_id,
                invocationMode: 'delegated',
              },
              authorization,
              { signal: signal, codeWorkspaces: fields.codeWorkspaces },
            ),
          };
        } catch (error) {
          if (signal.aborted) return { ok: false, error: ABORTED };
          if (!(error instanceof RunGrantError)) throw error;
          return { ok: false, error: refuseConsent(error) };
        }
      }
    }
    // After the grant: readiness is about the MCP tools the owner allowed, and a server
    // they left out is neither connected to nor a reason to refuse the schedule.
    if (fields.enabled) {
      const unready = await checkMCP(
        fields.agent_id,
        user,
        signal,
        limits,
        id,
        consent.mcpConsent,
        fields.mcpStrict === true,
      );
      if (unready) return { ok: false, error: unready };
    }
    // Project policy applies to a NEW insert only, and is therefore resolved AFTER every
    // replay lookup above. A committed create whose response was lost must still be
    // recoverable by an identical retry: applying today's policy first let a raised
    // requirement, a deleted project, or a moved pin answer 400 for a row that already
    // exists — pushing the client to rotate its key and create a duplicate schedule,
    // which is precisely what the idempotency key exists to prevent.
    const project = await resolveProject(user, limits, payload.chatProjectId);
    if (!project.ok) return project;
    // Fail fast on an obvious over-limit BEFORE retaining attachments, so the common
    // case never clears an upload TTL it then can't use. The {user, slot} partial
    // unique index below is the atomic arbiter for the concurrent-create race.
    if ((await deps.methods.countSchedulesByUser(user.id)) >= limits.maxPerUser) {
      // A concurrent first attempt with this key can have landed between the replay
      // lookup above and this count — and can itself be what filled the last slot.
      // The retry must resolve to that row, not be refused for being at capacity.
      const raced = await deps.methods.getScheduleByClientRequestId(
        user.id,
        payload.clientRequestId,
      );
      if (raced != null) {
        return replay(raced);
      }
      return { ok: false, error: limitReached(limits) };
    }
    // Past the replay lookup, so this is a genuinely new row and the current floor
    // applies to it. BEFORE the next-run computation below, which is a croner walk
    // wasted on a request this check refuses.
    const untimely = checkTiming(payload.cadence, payload.timezone, limits);
    if (untimely) return { ok: false, error: untimely };
    const cadence = storeCadence(payload.cadence, payload.timezone);
    const bounds = readBounds(cadence, payload);
    if (startsTooLate(bounds)) return { ok: false, error: START_AFTER_END };
    const next = nextRunOf({ id, cadence, timezone: payload.timezone, ...bounds });
    // Also for one created turned off: with its time gone it could never be turned on.
    if (next == null && hasEnd({ cadence, ...bounds })) return { ok: false, error: TIME_PASSED };
    const nextRunAt = payload.enabled ? next : undefined;
    // Retain attachments BEFORE creating, so a persisted (claimable) schedule never
    // references uploads still eligible for TTL expiry: that leaves no create-then-
    // retain window where a crash or a failed rollback makes the two inconsistent.
    // AFTER the floor check, for the same reason the capacity pre-check runs early:
    // it is deterministic, so retaining first meant every retry of the same rejected
    // payload extended the TTL of uploads no schedule will ever reference.
    if (payload.file_ids?.length && !(await retainFiles(payload.file_ids, user.id))) {
      return { ok: false, error: FILES_NOT_KEPT };
    }
    if (signal.aborted) return { ok: false, error: ABORTED };
    // Atomic cap: createScheduleWithSlot claims a free per-user slot via the
    // {user, slot} partial unique index, so concurrent creates can never exceed
    // maxPerUser. 'limit' means a concurrent racer took the last slot after the
    // pre-check above; the just-retained files are then unreferenced (a rare, minor
    // leak of the user's own uploads) — acceptable vs. a partial/expiring commit.
    // Inserted WITHOUT nextRunAt regardless of `enabled`: the engine claims by
    // nextRunAt, so the row is inert until armed below. That is what makes the
    // barrier re-check durable — every failure mode leaves a row that cannot fire,
    // rather than one that fires for an account already being erased. The reconciler's
    // unarmed sweep later arms anything left this way, so an inert row is a delay, not
    // a permanent state.
    const created = await deps.methods
      .createScheduleWithSlot(
        {
          ...fields,
          ...consent,
          cadence,
          startsAt: bounds.startsAt,
          endsAt: bounds.endsAt,
          maxRuns: bounds.maxRuns,
          retryAt: heldUntil(bounds),
          ...(source && {
            origin: { conversationId: source.conversationId },
            ...(source.needs && { needs: source.needs }),
            ...(source.toolless && { toolless: true }),
          }),
          chatProjectId: project.value,
          id,
          user: user.id as never,
          tenantId: user.tenantId,
          clientRequestDigest: digest,
        },
        limits.maxPerUser,
        source?.maxPerChat,
      )
      .catch((error) => {
        if (!(error instanceof FixedScheduleConflict)) throw error;
        return 'target_unavailable' as const;
      });
    if (created === 'target_unavailable') {
      return refused(400, 'fixed_schedule_target_unavailable', {
        code: 'fixed_schedule_target_unavailable',
      });
    }
    if (created === 'limit' || created === 'chat_limit') {
      // A CONCURRENT first attempt with this key can be what filled the last slot;
      // resolve to it rather than refusing the retry for being at capacity.
      const raced = await deps.methods.getScheduleByClientRequestId(
        user.id,
        payload.clientRequestId,
      );
      if (raced != null) {
        return replay(raced);
      }
      return {
        ok: false,
        error:
          created === 'chat_limit' && source
            ? chatLimitReached(source.maxPerChat)
            : limitReached(limits),
      };
    }
    if (created.id !== id) {
      // The allocator hit the idempotency index: a concurrent attempt with this key
      // committed first. That row is established — hand it to the replay path.
      return replay(created);
    }
    // FRESH insert (this attempt owns the row) from here down; compensation is safe.
    //
    // POST-INSERT barrier re-check. The admission check at the top of this handler
    // shrinks the window to roughly one request, but cannot close it: account deletion
    // can raise the barrier after we passed that check and before this insert landed,
    // and its one-shot disable scan would not have seen a row that did not exist yet.
    // Re-checking AFTER the write is what makes the barrier authoritative.
    if (await deps.isUserDeleting(user.id)) {
      // Best-effort tidy-up. Hard-deletes only the exact unarmed revision this
      // attempt inserted (a concurrent replay can have armed it, and the engine can
      // have claimed the armed row); anything past that is soft-deleted into the
      // ordinary drain-then-erase teardown. Its failure is reported but no longer
      // load-bearing for BILLING: even once the reconciler's sweep arms a residual
      // row, the fire path refuses it at the account-deletion barrier
      // (isOwnerDeleting). The residual is a retained row, not a billed generation.
      if (!(await compensateLateCreate(deps, id, user.id, created.configRevision ?? 0))) {
        return refused(500, 'unavailable', { error: 'Failed to roll back schedule creation' });
      }
      return ACCOUNT_DELETING;
    }
    // ARM last, through the SAME unarmed-guarded CAS the replay path and the
    // reconciler's sweep use — one arming write per schedule, ever. Fenced on the
    // revision stamped at insert: a PATCH racing this arm bumps configRevision, and
    // this POST must not overwrite the nextRunAt that PATCH derived from newer
    // config. Never updateScheduleById here: its claim-token rotation would fence an
    // occurrence the engine may have claimed off a row a concurrent replay armed
    // first, and its revision bump would break a concurrent PATCH's CAS.
    if (nextRunAt) {
      let armedNow: boolean;
      try {
        armedNow = await deps.methods.armSchedule(id, nextRunAt, created.configRevision ?? 0);
      } catch (armError) {
        // Roll back ONLY the exact unarmed, unedited revision this attempt inserted.
        // An ambiguously-committed arm, a concurrent replay that armed the row and
        // already answered 201, or a concurrent PATCH that edited it (even while
        // leaving it unarmed) all leave a row that must survive.
        logger.error(`[schedules] arming failed for ${id}; rolling back the create`, armError);
        const rolledBack = await deps.methods
          .deleteUnarmedSchedule(id, user.id, created.configRevision ?? 0)
          .catch(() => null);
        if (rolledBack === 'kept') {
          const current = await deps.methods.getScheduleById(id, user.id);
          if (current != null) {
            return { ok: true, value: { schedule: current, limits, replayed: false } };
          }
        }
        // A retry is always safe: the same key collides on the idempotency index and
        // resolves to whatever this attempt left behind (or a clean re-insert).
        return CREATE_FAILED;
      }
      // Whether THIS call armed or a concurrent actor got there first (a replay's
      // arm, a PATCH whose own arming governs), the response reports the row as it
      // now stands; only a row the deletion cascade claimed answers 410.
      const current = await deps.methods.getScheduleById(id, user.id);
      if (current == null) {
        return GONE;
      }
      if (!armedNow && current.nextRunAt == null && current.enabled) {
        // Unarmed with an unmoved revision would have matched the CAS; reaching here
        // means the revision moved to an edit that keeps it enabled but unarmed —
        // report it as-is, the reconciler's sweep recovers the arm.
        logger.warn(`[schedules] create for ${id} left unarmed after a concurrent edit`);
      }
      logger.info(`[schedules] created ${id} for user ${user.id}`);
      return { ok: true, value: { schedule: current, limits, replayed: false } };
    }
    logger.info(`[schedules] created ${id} for user ${user.id}`);
    return { ok: true, value: { schedule: created, limits, replayed: false } };
  }

  return {
    canCreateFixed,
    checkTiming,
    checkMCP,
    checkPayload,
    resolveProject,
    retainFiles,
    create,
  };
}
