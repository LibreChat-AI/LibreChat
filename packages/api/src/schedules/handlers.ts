import { logger, heldUntil, stoppedByPerson } from '@librechat/data-schemas';
import {
  grantLifetime,
  runMissedReasons,
  runRefusedReasons,
  decideScheduleWaitSchema,
  createSchedulePayloadSchema,
  updateSchedulePayloadSchema,
} from 'librechat-data-provider';
import type {
  TSchedule,
  ConfirmRunGrant,
  RunMissedReason,
  RunRefusedReason,
  TScheduleMCPWait,
  ScheduledMCPIdentity,
  ScheduledMCPEnrollment,
} from 'librechat-data-provider';
import type {
  ISchedule,
  IScheduleRun,
  UpdateScheduleOptions,
  AwayAgentTriggerDelivery,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type {
  ScheduleDeleteResult,
  ScheduleUserContext,
  FireableSchedule,
  ScheduleLimits,
  FireResult,
} from './types';
import type { GrantOfferOptions } from '~/agents/authority/service';
import type { ScheduleWriteDeps, Refusal } from './write';
import type { ServerRequest } from '~/types';
import {
  readBounds,
  requestUser,
  TIME_PASSED,
  limitReached,
  startsTooLate,
  refuseConsent,
  MAX_RUNS_USED,
  FILES_NOT_KEPT,
  START_AFTER_END,
  createScheduleWriter,
} from './write';
import { hasEnd, onceAt, isUsedUp, nextRunOf, readCadence, storeCadence } from './cadence';
import { resolveScheduleProjectId, DEFAULT_RUN_HISTORY_PAGE } from './types';
import { grantLength, RunGrantError } from '~/agents/authority/service';
import { preflightCode } from '~/agents/authority/preflight';
import { mayHaveStarted } from '~/agents/triggers/away';
import { getSafeErrorMetadata } from '~/utils/errors';

export { computeCreateDigest } from './write';

export interface SchedulesHandlersDeps extends ScheduleWriteDeps {
  /**
   * The grant an edit carries for a schedule that keeps its agent, from the owner's choice of
   * the schedule's own offer, for the configuration generation the edit makes. Throws a
   * `RunGrantError` like `grant`. Absent, an edit cannot carry an authorization.
   */
  renew?: (
    identity: ScheduledMCPIdentity,
    choice: ConfirmRunGrant,
    revision: number,
    options: GrantOfferOptions,
  ) => Promise<{ enrollment: ScheduledMCPEnrollment; basis: ScheduledMCPEnrollment | null }>;
  /** Serialized manual fire (acquires the schedule lease); null if already leased. */
  fireNow: (
    schedule: FireableSchedule,
    limits: ScheduleLimits,
    options?: { signal?: AbortSignal },
  ) => Promise<FireResult | null>;
  /** Looks for due runs at once, where this process is the one that starts them. */
  wake?: () => void;
  /** Which of these deliveries wait for a process that takes their run. */
  listAwayDeliveries?: (deliveryKeys: readonly string[]) => Promise<AwayAgentTriggerDelivery[]>;
  /**
   * Soft-deletes a schedule with quiescing: stops new claims, aborts in-flight
   * runs, and erases once drained. See ScheduleDeleteResult for the honest states.
   */
  deleteSchedule: (id: string, userId: string) => Promise<ScheduleDeleteResult>;
}

/** Soft-deleted rows re-checked for erasure per list request. Small: it is a retry for
 *  a rare stranded row, not a sweep, and it rides a user-facing read. */
const DEFERRED_ERASE_RETRY_LIMIT = 5;

/** Public projection of a schedule — an allowlist of the `TSchedule` fields, so internal
 *  bookkeeping (_id, tenantId, __v, claimToken, lease*, slot, deleting, countedFor,
 *  balanceSkipCount, bookkept, ...) never reaches the browser. */
export type WireSchedule = Pick<
  ISchedule,
  | 'id'
  | 'user'
  | 'name'
  | 'prompt'
  | 'agent_id'
  | 'timezone'
  | 'target'
  | 'targetConversationId'
  | 'chatProjectId'
  | 'codeWorkspaces'
  | 'file_ids'
  | 'enabled'
  | 'mcpStrict'
  | 'disabledReason'
  | 'startsAt'
  | 'endsAt'
  | 'maxRuns'
  | 'runsUsed'
  | 'finishedAt'
  | 'nextRunAt'
  | 'runCount'
  | 'failureCount'
  | 'configRevision'
  | 'createdAt'
  | 'updatedAt'
> &
  Pick<
    TSchedule,
    | 'hasMCPConsent'
    | 'accessEndsAt'
    | 'accessGivenAt'
    | 'cadence'
    | 'origin'
    | 'needs'
    | 'waiting'
    | 'mcpWait'
  > & {
    lastRun?: NonNullable<ISchedule['lastRun']> & { reason?: UnrunReason };
    /** See `TSchedule.inFlight`: the generating occurrences, from their own run rows. */
    inFlight?: Array<{ conversationId: string }>;
  };

type UnrunReason = RunMissedReason | RunRefusedReason;

/** Only generating occurrences are read for the list. `ScheduleRun` is indexed by
 *  status, not by user, and `started` rows are bounded globally by the capacity
 *  slots; `requires_action` rows accumulate for as long as their approvals wait. */
export const LISTED_RUN_STATUSES: readonly IScheduleRun['status'][] = ['started'];

/**
 * The chats a schedule's generating occurrences are producing. A reservation that
 * has not been dispatched yet carries no conversation id, and there is nothing to
 * look for until it does.
 */
export function toWireInFlight(
  runs: readonly IScheduleRun[],
): Array<{ conversationId: string }> | undefined {
  const chats = runs.flatMap((run) =>
    run.conversationId != null ? [{ conversationId: run.conversationId }] : [],
  );
  return chats.length > 0 ? chats : undefined;
}

function inFlightBySchedule(runs: readonly IScheduleRun[]): Map<string, IScheduleRun[]> {
  const grouped = new Map<string, IScheduleRun[]>();
  for (const run of runs) {
    const list = grouped.get(run.scheduleId);
    if (list) {
      list.push(run);
    } else {
      grouped.set(run.scheduleId, [run]);
    }
  }
  return grouped;
}

/** The reason code of a missed or refused run. Its row and card keep it where a failed run keeps
 *  text, so it is sent only when it is one of the known codes. */
function unrunReasonOf(status: string, error?: string): UnrunReason | undefined {
  if (status === 'missed') return runMissedReasons.find((reason) => reason === error);
  if (status === 'error') return runRefusedReasons.find((reason) => reason === error);
  return undefined;
}

/** Whether the run a schedule has due is still to start. The one before it may be going. */
function isWaiting(
  schedule: ISchedule,
  inFlight: readonly IScheduleRun[],
  limits?: Partial<Pick<ScheduleLimits, 'enabled'>>,
): boolean {
  const due = schedule.nextRunAt?.getTime();
  return (
    // Nothing starts it while schedules are off for its owner.
    limits?.enabled !== false &&
    schedule.enabled &&
    due != null &&
    due <= Date.now() &&
    !inFlight.some((run) => run.scheduledFor.getTime() === due)
  );
}

/** What the due run waits for. An earlier run's wait says nothing about this one. */
function toWireWait({ mcpWait, nextRunAt }: ISchedule): TScheduleMCPWait | undefined {
  if (mcpWait == null || mcpWait.scheduledFor.getTime() !== nextRunAt?.getTime()) return undefined;
  return {
    servers: mcpWait.servers,
    until: mcpWait.until.toISOString(),
    ...(mcpWait.decision != null && { decision: mcpWait.decision }),
  };
}

/**
 * From when until when the grant made for the schedule as it is now allows anything. One
 * withdrawn has ended for good.
 */
function accessTimes({
  mcpConsent,
  configRevision,
}: ISchedule): Pick<WireSchedule, 'accessEndsAt' | 'accessGivenAt'> {
  if (mcpConsent == null || mcpConsent.scheduleRevision !== (configRevision ?? 0)) return {};
  const { expiresAtMs, revoked } = grantLifetime(mcpConsent);
  if (revoked) return {};
  return {
    accessEndsAt: new Date(expiresAtMs).toISOString(),
    accessGivenAt: new Date(expiresAtMs - grantLength(mcpConsent)).toISOString(),
  };
}

function toWireLastRun(lastRun: ISchedule['lastRun']): WireSchedule['lastRun'] {
  const reason = lastRun && unrunReasonOf(lastRun.status, lastRun.error);
  return reason ? { ...lastRun!, reason } : lastRun;
}

/**
 * Public projection. `limits` is optional only for callers that have none to hand;
 * pass it wherever one is available so the card shows the destination a fire would
 * ACTUALLY use — an operator pin added after a row was written outranks its stored
 * id at fire time, and a projection reading the raw field would name the wrong
 * project until the owner next edits the schedule.
 */
export function toWireSchedule(
  schedule: ISchedule,
  limits?: Pick<ScheduleLimits, 'projectId'> &
    Partial<Pick<ScheduleLimits, 'enabled' | 'mcpConsent'>>,
  inFlight: readonly IScheduleRun[] = [],
): WireSchedule {
  const waiting = isWaiting(schedule, inFlight, limits);
  const mcpWait = waiting ? toWireWait(schedule) : undefined;
  return {
    id: schedule.id,
    ...(schedule.mcpConsent && { hasMCPConsent: true }),
    ...(limits?.mcpConsent?.enabled === true && accessTimes(schedule)),
    user: schedule.user,
    name: schedule.name,
    prompt: schedule.prompt,
    agent_id: schedule.agent_id,
    cadence: readCadence(schedule.cadence, schedule.timezone),
    timezone: schedule.timezone,
    target: schedule.target,
    ...(schedule.targetConversationId != null && {
      targetConversationId: schedule.targetConversationId,
    }),
    chatProjectId: resolveScheduleProjectId(limits ?? {}, schedule.chatProjectId),
    file_ids: schedule.file_ids,
    ...(schedule.codeWorkspaces !== undefined && { codeWorkspaces: schedule.codeWorkspaces }),
    enabled: schedule.enabled,
    ...(schedule.mcpStrict === true && { mcpStrict: true }),
    disabledReason: schedule.disabledReason,
    ...(schedule.startsAt != null && { startsAt: schedule.startsAt }),
    ...(schedule.endsAt != null && { endsAt: schedule.endsAt }),
    ...(schedule.maxRuns != null && {
      maxRuns: schedule.maxRuns,
      runsUsed: schedule.runsUsed ?? 0,
    }),
    ...(schedule.finishedAt != null && { finishedAt: schedule.finishedAt }),
    ...(schedule.origin != null && {
      origin: { conversationId: schedule.origin.conversationId },
    }),
    ...(schedule.needs != null && { needs: schedule.needs }),
    nextRunAt: schedule.nextRunAt,
    ...(waiting && { waiting: true }),
    ...(mcpWait && { mcpWait }),
    lastRun: toWireLastRun(schedule.lastRun),
    runCount: schedule.runCount,
    failureCount: schedule.failureCount,
    configRevision: schedule.configRevision,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
    ...(inFlight.length > 0 && { inFlight: toWireInFlight(inFlight) }),
  };
}

/** Sends why a write was refused; a caller that went away is owed no answer. */
function sendRefusal(res: Response, refusal: Refusal): void {
  if (refusal.code === 'aborted') return;
  res.status(refusal.status).json(refusal.body);
}

/**
 * Refuses a scheduling WRITE once the owner's account deletion has begun. A one-shot
 * disable scan can never close this race (a create landing after the scan is simply not
 * in it), so admission consults the durable user-level barrier instead. Fail-closed.
 */
async function rejectIfUserDeleting(
  deps: SchedulesHandlersDeps,
  userId: string,
  res: Response,
): Promise<boolean> {
  if (!(await deps.isUserDeleting(userId))) {
    return false;
  }
  res.status(410).json({ error: 'This account is being deleted' });
  return true;
}

type ScheduleHandler = (req: ServerRequest, res: Response) => Promise<void>;

export interface SchedulesHandlers {
  listSchedules: ScheduleHandler;
  getSchedule: ScheduleHandler;
  createSchedule: ScheduleHandler;
  updateSchedule: ScheduleHandler;
  deleteSchedule: ScheduleHandler;
  runScheduleNow: ScheduleHandler;
  decideWait: ScheduleHandler;
  listRunHistory: ScheduleHandler;
}

/** A history page's cursor: the last row's fire time and id, opaque to the client. */
export function encodeRunCursor(run: { firedAt?: Date | null; _id?: unknown }): string | undefined {
  if (run.firedAt == null || run._id == null) return undefined;
  return Buffer.from(`${new Date(run.firedAt).toISOString()}|${String(run._id)}`).toString(
    'base64url',
  );
}

/** The cursor back as a fire time and id, or null for anything this server did not issue. */
export function decodeRunCursor(cursor: string): { firedAt: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const firedAt = new Date(at ?? '');
  if (Number.isNaN(firedAt.getTime()) || !/^[a-f0-9]{24}$/.test(id ?? '')) return null;
  return { firedAt, id };
}

export function createSchedulesHandlers(deps: SchedulesHandlersDeps): SchedulesHandlers {
  const writer = createScheduleWriter(deps);

  function responseAbortSignal(req: ServerRequest, res: Response): AbortSignal {
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('Schedule request closed'));
    const detach = () => {
      req.off?.('aborted', abort);
      res.off?.('close', abort);
    };
    req.once?.('aborted', abort);
    res.once?.('close', abort);
    res.once?.('finish', detach);
    if (req.aborted === true || res.destroyed === true) abort();
    return controller.signal;
  }

  /**
   * Re-drives the FULL deletion of the caller's soft-deleted schedules, off the
   * response path.
   *
   * A `deleting` row is settled and erased by the delete request itself, or by the
   * terminal outcome write (erase-on-settle). Both are best-effort, and the
   * reconciler that would otherwise retry does not exist in the clustered
   * entrypoint. Meanwhile the row is HIDDEN from the owner's list, so once a delete
   * answers 503-unconfirmed there is no UI/API-list handle left to retry the drain
   * with — the "please retry" the response asks for has nothing to click.
   *
   * A read the owner performs anyway is therefore the re-driver: bounded, scoped to
   * their own rows, a no-op when nothing is deleting. Re-driving the WHOLE delete
   * (abort, settle, erase) rather than only the erase is what un-strands a row whose
   * active run never settled; every step is idempotent and evidence-guarded, so
   * repeated polls race harmlessly.
   */
  function retryDeferredDeletions(userId: string): void {
    void deps.methods
      .getDeletingScheduleIds(userId, DEFERRED_ERASE_RETRY_LIMIT)
      .then(async (ids) => {
        if (ids.length === 0) {
          return;
        }
        // Stamp BEFORE attempting: the read window is least-recently-attempted
        // first, so rows this pass touches rotate to the back and an owner with
        // more stuck rows than the limit reaches all of them across successive
        // lists instead of re-driving the same unconfirmable few forever.
        await deps.methods.markEraseAttempted(ids);
        await Promise.all(
          ids.map((id) => deps.deleteSchedule(id, userId).catch(() => 'unconfirmed')),
        );
      })
      .catch((err) => logger.warn('[schedules] deferred deletion retry failed', err));
  }

  async function listSchedules(req: ServerRequest, res: Response): Promise<void> {
    const user = requestUser(req);
    // Three independent, user-scoped reads; the generating runs ride alongside so
    // the list can name the chat each one is producing without a second round trip
    // per card.
    const [schedules, limits, inFlight] = await Promise.all([
      deps.methods.getSchedulesByUser(user.id),
      deps.getLimits(user),
      deps.methods.getActiveRunsForUser(user.id, LISTED_RUN_STATUSES),
    ]);
    const fixed = await writer.canCreateFixed(limits);
    const inFlightBySchedule_ = inFlightBySchedule(inFlight);
    retryDeferredDeletions(user.id);
    res.json({
      schedules: schedules.map((schedule) =>
        toWireSchedule(schedule, limits, inFlightBySchedule_.get(schedule.id)),
      ),
      limits: {
        maxPerUser: limits.maxPerUser,
        ...(fixed && { fixed: true }),
        ...(limits.mcpConsent?.enabled && { mcpConsent: true }),
        // minIntervalMinutes ships with the list so the dialog can refuse a cadence
        // the floor would reject, instead of surfacing it as a 400 after submit.
        minIntervalMinutes: limits.minIntervalMinutes,
        requireProject: limits.requireProject,
        ...(limits.projectId != null && { projectId: limits.projectId }),
        // This server fills a prompt's placeholders when it runs, so the dialog may offer them.
        placeholders: true,
        once: true,
        ends: true,
        starts: true,
        codeWorkspaces: limits.mcpConsent?.enabled === true,
      },
    });
  }

  async function getSchedule(req: ServerRequest, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const user = requestUser(req);
    // The run read starts before ownership is established, so it is scoped to the
    // caller — the same user-bound query the list uses — and narrowed here, rather
    // than a by-schedule read that would touch rows the caller may not own.
    const [schedule, limits, inFlight] = await Promise.all([
      deps.methods.getScheduleById(id, user.id),
      deps.getLimits(user),
      deps.methods.getActiveRunsForUser(user.id, LISTED_RUN_STATUSES),
    ]);
    if (schedule == null) {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    res.json(
      toWireSchedule(
        schedule,
        limits,
        inFlight.filter((run) => run.scheduleId === id),
      ),
    );
  }

  async function createSchedule(req: ServerRequest, res: Response): Promise<void> {
    const mcpSignal = responseAbortSignal(req, res);
    if (mcpSignal.aborted) return;
    const parsed = createSchedulePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid schedule payload', issues: parsed.error.issues });
      return;
    }
    const created = await writer.create(req, parsed.data, mcpSignal);
    if (!created.ok) {
      sendRefusal(res, created.error);
      return;
    }
    res.status(201).json(toWireSchedule(created.value.schedule, created.value.limits));
  }

  async function updateSchedule(req: ServerRequest, res: Response): Promise<void> {
    const mcpSignal = responseAbortSignal(req, res);
    if (mcpSignal.aborted) return;
    const parsed = updateSchedulePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid schedule payload', issues: parsed.error.issues });
      return;
    }
    // The fence input is not a schedule field: strip it before the emptiness check
    // and the update spread below, or it would count as an edit and be written to
    // the row.
    // Nor is the owner's choice of what the schedule may use: it rides with an edit.
    const { expectedConfigRevision, authorization, ...editedFields } = parsed.data;
    // A field-less PATCH is not a harmless no-op: updateScheduleById rotates the claim
    // token and bumps the config revision on every write, so an empty update would
    // fence a legitimate in-flight occurrence — its terminal bookkeeping revision-
    // fences to a no-op, and a fire in the POST-to-controller window is refused at
    // the admission boundary without ever running. Refuse before touching fencing.
    if (Object.keys(editedFields).length === 0) {
      res.status(400).json({ error: 'Schedule update must include at least one field' });
      return;
    }
    const { id } = req.params as { id: string };
    const user = requestUser(req);
    if (await rejectIfUserDeleting(deps, user.id, res)) {
      return;
    }
    const existing = await deps.methods.getScheduleById(id, user.id);
    if (mcpSignal.aborted) return;
    if (existing == null) {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    // Client-side revision fence: the dialog rebuilds compound fields (cadence)
    // from the snapshot it opened with, so an edit from another tab is invisible
    // to the fresh-read fence below — the payload is internally consistent with a
    // row that no longer exists. Refuse before any side effect (file holds) when
    // the client says which revision it edited.
    if (expectedConfigRevision != null && existing.configRevision !== expectedConfigRevision) {
      res.status(409).json({ error: 'Schedule was modified concurrently. Please retry.' });
      return;
    }
    const limits = await deps.getLimits(user);
    // When the owner's config disables schedules, block edits that keep the
    // schedule enabled; still allow turning one OFF.
    if (!limits.enabled && (parsed.data.enabled ?? existing.enabled)) {
      res.status(403).json({ error: 'Scheduled chats are disabled' });
      return;
    }
    const invalid = await writer.checkPayload(req, parsed.data, limits, existing.timezone);
    if (invalid) {
      sendRefusal(res, invalid);
      return;
    }
    // A different agent never silently inherits another agent's saved roots.
    const agentChanged =
      editedFields.agent_id != null && editedFields.agent_id !== existing.agent_id;
    if (
      existing.target === 'fixed' &&
      (agentChanged ||
        editedFields.target != null ||
        (editedFields.chatProjectId !== undefined &&
          (editedFields.chatProjectId ?? undefined) !== (existing.chatProjectId ?? undefined)))
    ) {
      res.status(409).json({ code: 'fixed_schedule_target_immutable' });
      return;
    }
    if (
      agentChanged &&
      editedFields.codeWorkspaces === undefined &&
      existing.codeWorkspaces !== undefined
    )
      editedFields.codeWorkspaces = null;
    const workspaces =
      editedFields.codeWorkspaces === undefined
        ? existing.codeWorkspaces
        : editedFields.codeWorkspaces;
    if (
      editedFields.codeWorkspaces != null &&
      (limits.mcpConsent?.enabled !== true ||
        authorization == null ||
        deps.grant == null ||
        deps.renew == null)
    ) {
      sendRefusal(res, refuseConsent(new RunGrantError('consent_invalid')));
      return;
    }
    const timezone = parsed.data.timezone ?? existing.timezone;
    const wire = parsed.data.cadence ?? readCadence(existing.cadence, existing.timezone);
    // Stored again for a changed zone too: a one-time cadence is kept as that zone's clock.
    const cadence = storeCadence(wire, timezone);
    const enabled = parsed.data.enabled ?? existing.enabled;
    // Timing is the CADENCE AND THE ZONE it is read in: the same expression is a
    // different schedule in another zone, and `0 0,12 * * *` moved from UTC into
    // America/New_York goes from a 12-hour gap to an 11-hour one on spring-forward
    // day. A timezone-only PATCH therefore faces the floor exactly as a cadence one
    // does, whatever the row's enabled state; checking only a SUBMITTED cadence let a
    // disabled row be retimed under the floor and rejected later at enable.
    const timingChanged = parsed.data.cadence != null || parsed.data.timezone != null;
    const at = onceAt(cadence);
    const bounds = readBounds(cadence, parsed.data, existing);
    const { startsAt, endsAt, maxRuns } = bounds;
    const startChanged = startsAt?.getTime() !== existing.startsAt?.getTime();
    const endChanged = endsAt?.getTime() !== existing.endsAt?.getTime();
    const limitChanged = maxRuns !== existing.maxRuns;
    const boundsChanged = startChanged || endChanged || limitChanged;
    if ((startChanged || endChanged) && startsTooLate(bounds)) {
      sendRefusal(res, START_AFTER_END);
      return;
    }
    /** Counted from when the number is first set; raising it keeps what was counted. */
    const runsUsed = existing.maxRuns == null ? 0 : (existing.runsUsed ?? 0);
    const usedUp = isUsedUp({ maxRuns, runsUsed });
    if (usedUp && (limitChanged || (enabled && !existing.enabled))) {
      sendRefusal(res, MAX_RUNS_USED);
      return;
    }
    // Measured on the EFFECTIVE pair, so a bare {enabled:true} still cannot re-enable
    // a schedule that now runs too often, and a pure rename of a disabled row below a
    // raised floor is still left alone: it changes no timing and the API accepts it.
    const untimely = timingChanged || enabled ? writer.checkTiming(wire, timezone, limits) : null;
    if (untimely) {
      sendRefusal(res, untimely);
      return;
    }
    // A supplied agent_id is validated in validatePayload; when an edit omits it
    // but leaves the schedule enabled (e.g. toggling `enabled` back on after an
    // agent_deleted/permission_revoked auto-disable), re-validate the STORED
    // agent too. Otherwise re-enabling clears disabledReason for a target the
    // next fire would immediately reject and disable again.
    if (
      enabled &&
      parsed.data.agent_id == null &&
      !(await deps.canViewAgent(existing.agent_id, req))
    ) {
      res.status(400).json({ error: 'Agent not found or not accessible' });
      return;
    }
    /**
     * An edit ends the grant the schedule had. Where the owner sent their choice with it, the
     * grant is made again here and written in the same update, for the revision that update
     * makes, so the schedule is never left waiting for a second step.
     */
    let regrant: ISchedule['mcpConsent'];
    /** The stored grant `regrant` was decided against: what the write is allowed to replace. */
    let basis: ISchedule['mcpConsent'] | null = existing.mcpConsent ?? null;
    if (
      limits.mcpConsent?.enabled === true &&
      authorization != null &&
      deps.grant != null &&
      deps.renew != null
    ) {
      const agentId = parsed.data.agent_id ?? existing.agent_id;
      const identity: ScheduledMCPIdentity = {
        scheduleId: existing.id,
        ownerId: user.id,
        tenantId: user.tenantId ?? null,
        agentId,
        invocationMode: 'delegated',
      };
      const revision = (existing.configRevision ?? 0) + 1;
      const { expectedRevision, ...choice } = authorization;
      try {
        // Another agent: there is no stored grant for it, so the choice is made from that
        // agent's offer, as for a new schedule. The same agent: from the schedule's own.
        if (agentId === existing.agent_id) {
          const renewed = await deps.renew(
            identity,
            { ...choice, expectedRevision: expectedRevision ?? null },
            revision,
            { signal: mcpSignal, codeWorkspaces: editedFields.codeWorkspaces },
          );
          regrant = renewed.enrollment;
          basis = renewed.basis;
        } else
          regrant = await deps.grant(identity, choice, {
            signal: mcpSignal,
            revision,
            codeWorkspaces: workspaces,
          });
      } catch (error) {
        if (mcpSignal.aborted) return;
        if (!(error instanceof RunGrantError)) throw error;
        sendRefusal(res, refuseConsent(error));
        return;
      }
    }
    const strict = (parsed.data.mcpStrict ?? existing.mcpStrict) === true;
    // Only strict edits need the proposed grant for bearer authorization. Keep
    // permissive edits from waiting on a new server's bearer resolver.
    const probe =
      strict && regrant
        ? {
            ...regrant,
            replaces: {
              agentId: existing.agent_id,
              configRevision: existing.configRevision ?? 0,
              revision: basis?.revision ?? null,
            },
          }
        : regrant;
    const unready = enabled
      ? await writer.checkMCP(
          parsed.data.agent_id ?? existing.agent_id,
          user,
          mcpSignal,
          limits,
          existing.id,
          probe,
          strict,
        )
      : null;
    if (unready) {
      sendRefusal(res, unready);
      return;
    }
    // The destination is re-resolved on every edit that leaves the schedule ENABLED,
    // against the stored id when this PATCH does not touch the field — the same shape
    // as the stored-agent and effective-cadence rechecks above, and for the same
    // reason: an edit that "succeeds" into a state the next fire auto-disables is not
    // a success. A disabling edit skips the requirement so a schedule stopped by a
    // project_required/project_deleted auto-disable can still be turned off or renamed.
    let chatProjectId: string | undefined;
    if (enabled) {
      const resolved = await writer.resolveProject(
        user,
        limits,
        parsed.data.chatProjectId,
        existing.chatProjectId,
      );
      if (!resolved.ok) {
        sendRefusal(res, resolved.error);
        return;
      }
      if (existing.target === 'fixed' && resolved.value !== (existing.chatProjectId ?? undefined)) {
        res.status(409).json({ code: 'fixed_schedule_target_immutable' });
        return;
      }
      chatProjectId = resolved.value;
    } else if (parsed.data.chatProjectId !== undefined) {
      // `!== undefined`, so an explicit `null` lands here too: a pin disagreement is
      // refused whether the edit assigns a different project or clears the scope
      // outright. Only the REQUIREMENT is waived for a disabling edit — without that
      // distinction a pinned deployment accepted `{enabled: false, chatProjectId: null}`
      // and unset the row while still reporting the pin back on the wire.
      const resolved = await writer.resolveProject(
        user,
        limits,
        parsed.data.chatProjectId,
        undefined,
        { enforceRequirement: false },
      );
      if (!resolved.ok) {
        sendRefusal(res, resolved.error);
        return;
      }
      chatProjectId = resolved.value;
    }
    const cadenceChanged = timingChanged || parsed.data.enabled != null;
    const reEnabled = parsed.data.enabled === true && existing.enabled === false;
    // RECOVERY: an enabled schedule with no nextRunAt is inert — claimDueSchedule sorts
    // on nextRunAt and can never select it. Creation arms in a second write, so a crash
    // or a failed arm leaves exactly this state; re-arm on ANY edit rather than only a
    // cadence one, or a name/prompt edit would silently leave it dead.
    const needsArming = existing.nextRunAt == null;
    // `chatProjectId` is resolved, not copied: an operator pin rewrites it even when
    // this PATCH never mentioned the field, so the row converges on the policy
    // instead of drifting until the owner happens to touch the picker.
    const {
      cadence: _cadence,
      startsAt: _startsAt,
      endsAt: _endsAt,
      maxRuns: _maxRuns,
      chatProjectId: _project,
      ...plain
    } = editedFields;
    const held = heldUntil(bounds);
    const moveHold = startChanged || limitChanged;
    const update: Partial<ISchedule> = {
      ...plain,
      ...(timingChanged && { cadence }),
      ...(startChanged && startsAt != null && { startsAt }),
      ...(endChanged && endsAt != null && { endsAt }),
      // Only where it is first set: a run may be counted between the read above and this write.
      ...(limitChanged && maxRuns != null && { maxRuns }),
      ...(maxRuns != null && existing.maxRuns == null && { runsUsed: 0 }),
      ...(moveHold && held != null && { retryAt: held }),
    };
    // Editing a schedule its owner never authorized ends its exemption: from here on its
    // MCP tools need a grant. Pausing or resuming it is not an edit.
    if (regrant) update.mcpConsent = regrant;
    else if (
      limits.mcpConsent?.enabled === true &&
      existing.mcpConsent === undefined &&
      existing.mcpConsentRequired !== true &&
      Object.keys(editedFields).some((key) => key !== 'enabled')
    )
      update.mcpConsentRequired = true;
    // ONLY an explicit `null` clears the scope. A disabling edit resolves nothing and
    // must leave the stored destination intact, or turning a schedule off would
    // silently forget where its runs used to land.
    const clearsProject = parsed.data.chatProjectId === null && chatProjectId == null;
    if (chatProjectId != null) {
      update.chatProjectId = chatProjectId;
    }
    if (enabled && (cadenceChanged || boundsChanged || needsArming)) {
      const nextRunAt = nextRunOf({ id: existing.id, cadence, timezone, ...bounds, runsUsed });
      // A rename while its last run is still going leaves nothing to arm, which is right.
      const sameEnd =
        at != null
          ? at.getTime() === onceAt(existing.cadence)?.getTime()
          : hasEnd({ cadence, ...bounds }) && !boundsChanged && !timingChanged;
      const running = existing.enabled && sameEnd;
      if (nextRunAt == null && !running) {
        if (usedUp) sendRefusal(res, MAX_RUNS_USED);
        else if (hasEnd({ cadence, ...bounds })) sendRefusal(res, TIME_PASSED);
        else res.status(400).json({ error: 'Schedule has no computable next run' });
        return;
      }
      if (nextRunAt != null) update.nextRunAt = nextRunAt;
    }
    /** A finished schedule gave its place back, so turning it on takes one again. */
    const revived = reEnabled && existing.finishedAt != null;
    if (reEnabled) {
      update.failureCount = 0;
      update.balanceSkipCount = 0;
    }
    const clears = {
      ...(startChanged && startsAt == null && { startsAt: 1 as const }),
      ...(endChanged && endsAt == null && { endsAt: 1 as const }),
      ...(limitChanged && maxRuns == null && { maxRuns: 1 as const, runsUsed: 1 as const }),
      ...(limitChanged &&
        (maxRuns == null || existing.maxRuns == null) && { runsUsedFor: 1 as const }),
      ...(moveHold && held == null && { retryAt: 1 as const }),
    };
    const unset =
      reEnabled || clearsProject || Object.keys(clears).length > 0 || regrant
        ? {
            ...clears,
            ...(revived && { finishedAt: 1 as const }),
            ...(reEnabled && { disabledReason: 1 as const }),
            ...(clearsProject && { chatProjectId: 1 as const }),
            // Authorized again in this write: it no longer waits for its owner.
            ...(regrant && { mcpConsentRequired: 1 as const }),
          }
        : undefined;
    // Retain the new attachments BEFORE committing the edit, so a retention failure
    // leaves the ENTIRE schedule unchanged rather than persisting prompt/cadence/
    // agent/enabled changes while only reverting file_ids. A file whose TTL was
    // cleared before the edit failed simply persists unreferenced (the user's own
    // upload) — a minor leak, not a partial config change future runs would use.
    if (
      parsed.data.file_ids?.length &&
      !(await writer.retainFiles(parsed.data.file_ids, user.id))
    ) {
      sendRefusal(res, FILES_NOT_KEPT);
      return;
    }
    // Re-enabling with STORED attachments: the bounded upload hold only renews while
    // the schedule fires, so a schedule that sat disabled past the hold can have lost
    // its uploads. Validate the effective list and renew its hold now, mirroring the
    // stored-agent recheck above — otherwise the re-enable succeeds and the next run
    // silently fires without the missing files instead of telling the user to
    // replace them.
    if (reEnabled && parsed.data.file_ids == null && existing.file_ids?.length) {
      // Deduped before the count comparison: the ownership query returns one doc
      // per unique id, so a legacy row holding the same id twice would otherwise
      // read as a missing file. New payloads are deduped at the schema.
      const storedIds = Array.from(new Set(existing.file_ids));
      const stillOwned = await deps.filterOwnedFileIds(storedIds, user.id);
      if (stillOwned.length !== storedIds.length) {
        res.status(400).json({
          error:
            'One or more attached files are no longer available. Replace the attachments before re-enabling.',
        });
        return;
      }
      if (!(await writer.retainFiles(storedIds, user.id))) {
        sendRefusal(res, FILES_NOT_KEPT);
        return;
      }
    }
    if (mcpSignal.aborted) return;
    // FENCED on the revision this edit was computed from. `nextRunAt` above is derived
    // from (cadence, timezone) resolved against the row read at the top of this handler,
    // so two overlapping edits — one changing cadence, one changing timezone — would
    // each persist a nextRunAt consistent with neither final state, and it would stay
    // wrong until the next edit (advanceSchedule recomputes from the row, so a fire
    // propagates the bad occurrence rather than repairing it). configRevision is already
    // the row's edit generation and is $inc'd inside the same atomic update, so the
    // loser simply retries against fresh state.
    const options: UpdateScheduleOptions = {
      expectedConfigRevision: existing.configRevision,
      // Nor does a run that ends a one-time schedule move the generation, and it gives the
      // schedule's place back, which `revived` above was decided on.
      expectedFinishedAt: existing.finishedAt ?? null,
      // Consent writes do not move the edit generation: the new grant replaces the stored
      // one only if that is still the grant it was decided against, untouched since.
      ...(regrant && { replacesMCPConsent: basis }),
      ...(!regrant &&
        existing.mcpConsent &&
        existing.mcpConsent.scheduleRevision === existing.configRevision &&
        Object.keys(editedFields).every((key) => key === 'enabled') &&
        !clearsProject &&
        (chatProjectId == null || chatProjectId === existing.chatProjectId) && {
          preserveMCPConsentRevision: existing.mcpConsent.revision,
        }),
    };
    const schedule = revived
      ? await deps.methods.updateScheduleWithSlot(
          existing.id,
          user.id,
          update,
          unset,
          options,
          limits.maxPerUser,
        )
      : await deps.methods.updateScheduleById(existing.id, user.id, update, unset, options);
    if (schedule === 'limit') {
      sendRefusal(res, limitReached(limits));
      return;
    }
    if (schedule == null) {
      // Either the row is gone, or a concurrent edit moved the revision. Distinguish
      // them so the owner sees a retryable conflict rather than a phantom 404.
      const stillThere = await deps.methods.getScheduleById(existing.id, user.id);
      if (stillThere != null) {
        // Same edit generation, so it was the grant that moved: revoked, confirmed again, or
        // marked by a run. The owner's choice was made from what is no longer stored.
        if (
          regrant &&
          stillThere.configRevision === existing.configRevision &&
          stillThere.finishedAt?.getTime() === existing.finishedAt?.getTime()
        ) {
          sendRefusal(res, refuseConsent(new RunGrantError('consent_changed')));
          return;
        }
        res.status(409).json({ error: 'Schedule was modified concurrently. Please retry.' });
        return;
      }
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    res.json(toWireSchedule(schedule, limits));
  }

  async function deleteSchedule(req: ServerRequest, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    // Quiesce-then-erase: disable + mark deleting (stops new claims, hides it),
    // abort in-flight loopback jobs, and erase once drained — so a live run's
    // evidence is never destroyed out from under it.
    const result = await deps.deleteSchedule(id, requestUser(req).id);
    if (result === 'not_found') {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    // HONEST failure: at least one active run could not be confirmed stopped, so its
    // generation may still be producing and billing. The schedule is already hidden
    // and fenced (no new claims), and the delete is idempotent — a retry re-runs the
    // drain. Reporting success here would claim the run was stopped.
    if (result === 'unconfirmed') {
      res.set('Retry-After', '30');
      res.status(503).json({
        error: 'Could not confirm the active run was stopped. Please retry shortly.',
      });
      return;
    }
    // 202 for `draining`: the aborts were delivered but a generation has not yet
    // recorded its terminal outcome. The schedule is hidden and erasure follows the
    // settlement (erase-on-settle), in any topology.
    res.status(result === 'draining' ? 202 : 200).json({ id });
  }

  async function runScheduleNow(req: ServerRequest, res: Response): Promise<void> {
    const signal = responseAbortSignal(req, res);
    if (signal.aborted) return;
    const { id } = req.params as { id: string };
    if (await rejectIfUserDeleting(deps, requestUser(req).id, res)) {
      return;
    }
    const schedule = await deps.methods.getScheduleById(id, requestUser(req).id);
    if (schedule == null) {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    if (!schedule.enabled && schedule.codeWorkspaces != null) {
      res.status(409).json({ code: 'workspace_enable_required' });
      return;
    }
    const limits = await deps.getLimits(requestUser(req));
    if (signal.aborted) return;
    const result = await deps.fireNow(schedule, limits, { signal });
    if (signal.aborted) return;
    if (result == null) {
      res.status(409).json({
        error: 'A run for this schedule is already in progress',
        skipped: 'overlap',
      });
      return;
    }
    if (!result.fired) {
      if (result.skipped === 'workspace_enable_required') {
        res.status(409).json({ code: result.skipped });
        return;
      }
      // A limiter refusal is the caller's own quota, not a conflicting schedule state,
      // so answer 429 rather than burying it in the generic 409.
      const failedMCP = result.mcp?.filter((outcome) => outcome.status !== 'ready') ?? [];
      const mcpStatus = failedMCP.length > 0 ? preflightCode(failedMCP) : undefined;
      let status = 409;
      if (result.skipped === 'rate_limited') status = 429;
      else if (mcpStatus === 'mcp_unavailable' || result.mcpPreflightUnavailable === true)
        status = 503;
      else if (mcpStatus != null) status = 400;
      const error =
        result.skipped === 'rate_limited'
          ? 'Too many messages. Try running this schedule again shortly.'
          : (result.error ?? `Run skipped (${result.skipped ?? 'unknown'})`);
      const responseCode =
        mcpStatus ?? (result.mcpPreflightUnavailable === true ? 'mcp_unavailable' : undefined);
      res.status(status).json({
        error,
        skipped: result.skipped,
        mcp: result.mcp,
        ...(responseCode != null ? { code: responseCode } : {}),
      });
      return;
    }
    res.json({ scheduleId: schedule.id, conversationId: result.conversationId, status: 'started' });
  }

  /**
   * The owner's answer to a run that waits for a server: go on without it, or not at all. The
   * scheduler carries it out, so the run is started or skipped in one place only.
   */
  async function decideWait(req: ServerRequest, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const user = requestUser(req);
    if (await rejectIfUserDeleting(deps, user.id, res)) {
      return;
    }
    const parsed = decideScheduleWaitSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    const { action, scheduledFor } = parsed.data;
    const [decided, limits] = await Promise.all([
      deps.methods.decideScheduleWait(id, user.id, new Date(scheduledFor), action),
      deps.getLimits(user),
    ]);
    if (decided == null) {
      res.status(409).json({ error: 'This run is not waiting anymore', code: 'wait_over' });
      return;
    }
    deps.wake?.();
    res.json(toWireSchedule(decided, limits));
  }

  /** The deliveries of the runs on this page that no process has taken yet: one read at most. */
  async function readWaiting(runs: readonly IScheduleRun[]): Promise<ReadonlySet<string>> {
    const keys = runs.flatMap((run) =>
      run.status === 'started' && run.deliveryKey != null ? [run.deliveryKey] : [],
    );
    if (keys.length === 0 || deps.listAwayDeliveries == null) return new Set();
    try {
      const away = await deps.listAwayDeliveries(keys);
      return new Set(
        away.flatMap((delivery) => (mayHaveStarted(delivery) ? [] : [delivery.deliveryKey])),
      );
    } catch (error) {
      logger.warn('[schedules] could not tell which runs wait', getSafeErrorMetadata(error));
      return new Set();
    }
  }

  /**
   * One page of the caller's runs across all their schedules, newest first, for the
   * Automations activity list. Owner-scoped like the list; the tenant comes from the
   * request's scope. A cursor this server did not issue is refused, never ignored.
   */
  async function listRunHistory(req: ServerRequest, res: Response): Promise<void> {
    const user = requestUser(req);
    const { before, limit } = req.query as { before?: unknown; limit?: unknown };
    const cursor =
      typeof before === 'string' && before !== '' ? decodeRunCursor(before) : undefined;
    if (cursor === null) {
      res.status(400).json({ code: 'invalid_cursor' });
      return;
    }
    const asked = Number(limit);
    try {
      // The page sizes are the deployment's for this caller, as every other schedule limit is.
      const page = (await deps.getLimits(user)).history ?? DEFAULT_RUN_HISTORY_PAGE;
      const size =
        Number.isInteger(asked) && asked > 0 ? Math.min(asked, page.maxPageSize) : page.pageSize;
      const rows = await deps.methods.listScheduleRunHistory(user.id, {
        ...(cursor != null && { before: cursor }),
        limit: size,
      });
      const last = rows.length === size ? rows[rows.length - 1] : undefined;
      const next = last != null ? encodeRunCursor(last) : undefined;
      const waiting = await readWaiting(rows);
      res.json({
        runs: rows.map((run) => {
          const reason =
            run.status === 'skipped_overlap' && run.error === 'previous_waiting'
              ? run.error
              : unrunReasonOf(run.status, run.error);
          return {
            id: String(run._id),
            scheduleId: run.scheduleId,
            scheduledFor: new Date(run.scheduledFor).toISOString(),
            ...(run.firedAt != null && { firedAt: new Date(run.firedAt).toISOString() }),
            // A run's stored `error` can hold exception text from a failed enqueue or preflight,
            // so it is never sent: the status is the code the list shows, with the reason code
            // of a missed, refused or passed over run.
            status: run.status,
            ...(reason && { reason }),
            ...(run.deliveryKey != null &&
              waiting.has(run.deliveryKey) && { waiting: true as const }),
            ...(stoppedByPerson(run) && { stopped: true }),
            ...(run.conversationId != null && { conversationId: run.conversationId }),
            ...(run.durationMs != null && { durationMs: run.durationMs }),
          };
        }),
        ...(next != null && { next }),
      });
    } catch (error) {
      logger.error('[schedules] run history read failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      res.status(500).json({ code: 'schedule_runs_unavailable' });
    }
  }

  return {
    listSchedules,
    getSchedule,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    runScheduleNow,
    decideWait,
    listRunHistory,
  };
}

export type { ScheduleUserContext };
