import { z } from 'zod';
import type { CodeWorkspaceSelection } from '../code/workspace';
import type { ToolNeeds } from './subscriptions';
import type { Agents } from './agents';
import {
  scheduleAuthorizationSchema,
  runGrantFailureReasonSchema,
  scheduleReauthorizationSchema,
} from './runGrant';
import { codeWorkspaceDefaultsSchema } from '../code/workspace';
import { partialWithoutDefaults } from '../zod';

/** The tools behind the `schedule` capability. */
export const CREATE_SCHEDULE = 'create_schedule';
export const LIST_SCHEDULES = 'list_schedules';
export const CANCEL_SCHEDULE = 'cancel_schedule';
/** Starts the description of a `create_schedule` approval, before the name of the agent. The
 *  agent reads it too, as the answer to a call that the person refused. */
export const SCHEDULE_AGENT_LABEL = 'Created only with approval. Agent: ';
const SCHEDULE_REASON =
  /^Created only with approval\. (?:Ends within (\d+) days?\. )?(?:(Runs may use all tools)\. )?(?:Id: ([\w-]+)\. )?Agent: /;

/** The description of a `create_schedule` approval. `days` is for a repeating schedule that names
 *  no end where the server ends it, which its arguments do not say. `agentId` is for a reader who
 *  can choose the tools of the runs with the yes, `allTools` for one who has nothing to choose. */
export function scheduleReason(
  agent: string,
  days?: number,
  { agentId, allTools }: { agentId?: string; allTools?: boolean } = {},
): string {
  const end = days == null ? '' : `Ends within ${days} ${days === 1 ? 'day' : 'days'}. `;
  const id = agentId != null && /^[\w-]+$/.test(agentId) ? `Id: ${agentId}. ` : '';
  const all = allTools ? 'Runs may use all tools. ' : '';
  return `${SCHEDULE_AGENT_LABEL.replace('Agent: ', () => `${end}${all}${id}Agent: `)}${agent}`;
}

/** Reads what `scheduleReason` wrote, or nothing for any other text. */
export function readScheduleReason(
  text: string | undefined,
): { agent: string; days?: number; agentId?: string; allTools?: boolean } | undefined {
  const match = text == null ? null : SCHEDULE_REASON.exec(text);
  if (text == null || match == null) return undefined;
  const agent = text.slice(match[0].length);
  return {
    agent,
    ...(match[1] != null && { days: Number(match[1]) }),
    ...(match[2] != null && { allTools: true }),
    ...(match[3] != null && { agentId: match[3] }),
  };
}

/** Cadences the dialog builds from structured pickers (hour, minute, weekday). */
export const scheduleStructuredFrequencies = ['hourly', 'daily', 'weekdays', 'weekly'] as const;
export type ScheduleStructuredFrequency = (typeof scheduleStructuredFrequencies)[number];

export const scheduleFrequencies = [...scheduleStructuredFrequencies, 'cron', 'once'] as const;
export type ScheduleFrequency = (typeof scheduleFrequencies)[number];

/** Bounds a stored expression. Generous for five fields, because each one can hold a
 *  list: an every-minute-of-the-hour cadence spelled out runs past two hundred chars. */
export const SCHEDULE_CRON_MAX_LENGTH = 256;

export const SCHEDULE_PROMPT_MAX = 32_000;

/** Bounds `maxRuns` to a number that still reads as one: hourly runs for a century are fewer. */
export const SCHEDULE_MAX_RUNS = 1_000_000;

export const scheduleTargets = ['new', 'fixed'] as const;
export type ScheduleTarget = (typeof scheduleTargets)[number];

export type ScheduleDisabledReason =
  | 'mcp_reauth_required'
  | 'mcp_configuration_missing'
  | 'mcp_permission_denied'
  | 'too_many_failures'
  | 'agent_deleted'
  | 'invalid_schedule'
  | 'permission_revoked'
  | 'insufficient_balance'
  | 'project_deleted'
  | 'project_required'
  | 'sign_in_required'
  /** A one-time schedule whose moment passed without a run. */
  | 'missed';

export type ScheduleRunStatus =
  | 'started'
  | 'requires_action'
  | 'success'
  | 'error'
  | 'interrupted'
  | 'skipped_overlap'
  | 'skipped_balance'
  /** Its owner, or the schedule's setting, had it wait for an MCP server and then not run. */
  | 'skipped_mcp'
  /** An event subscription's delivery its hourly cap left out. */
  | 'skipped_cap'
  /** An event subscription's delivery refused before its run started; the row keeps why. */
  | 'refused'
  /** An occurrence given up because it could not start in time: nothing ran. */
  | 'missed';

export const structuredCadenceSchema = z.object({
  frequency: z.enum(scheduleStructuredFrequencies),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  daysOfWeek: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .transform((days) => Array.from(new Set(days)))
    .optional(),
});
export type TStructuredCadence = z.infer<typeof structuredCadenceSchema>;

/**
 * A raw cron expression carries its own hour and minute, so it cannot share the
 * structured shape: there is no single `hour` for `0 9,17 * * 1-5`. Syntax is
 * validated server-side by croner, the same parser the engine fires from, rather
 * than by a regex that would accept patterns croner then rejects at fire time.
 */
export const cronCadenceSchema = z.object({
  frequency: z.literal('cron'),
  expression: z.string().trim().min(1).max(SCHEDULE_CRON_MAX_LENGTH),
});
export type TCronCadence = z.infer<typeof cronCadenceSchema>;

const MINUTE_MS = 60_000;

/**
 * How far ahead one run may be. It is stored as a yearly expression, which a server from
 * before one-time schedules follows, so an earlier match of that expression would run it too
 * soon. A year less a day leaves room for the clock changes and jitter around that match.
 */
export const ONCE_MAX_DAYS = 364;

/** A run that starts this long after it was due is told so, and shown as late. */
const LATE_AFTER_MS = 5 * MINUTE_MS;

/** How late a run started, or 0 for the delay any run may have. */
export function lateMs(due: string | Date, started: string | Date): number {
  const late = new Date(started).getTime() - new Date(due).getTime();
  return late >= LATE_AFTER_MS ? late : 0;
}

/** The engine works in whole minutes, so an instant inside one runs at the end of it. */
export const toWholeMinute = (at: Date): Date =>
  new Date(Math.ceil(at.getTime() / MINUTE_MS) * MINUTE_MS);

/**
 * One run at one moment. `at` is an instant, not a wall-clock time, so a clock change or a
 * later edit of the schedule's zone never moves it; the zone only decides how it is shown.
 *
 * `hour` and `minute` are that moment in the schedule's zone. The server adds them for a
 * browser tab from before one-time schedules, which formats them for every cadence it does
 * not know, and ignores them when they are sent back.
 */
export const onceCadenceSchema = z.object({
  frequency: z.literal('once'),
  at: z
    .string()
    .datetime({ offset: true })
    .transform((at) => toWholeMinute(new Date(at)).toISOString()),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
});
export type TOnceCadence = z.infer<typeof onceCadenceSchema>;

export const scheduleCadenceSchema = z.discriminatedUnion('frequency', [
  structuredCadenceSchema,
  cronCadenceSchema,
  onceCadenceSchema,
]);
export type TScheduleCadence = z.infer<typeof scheduleCadenceSchema>;

export const isCronCadence = (cadence: TScheduleCadence): cadence is TCronCadence =>
  cadence.frequency === 'cron';

export const isOnceCadence = (cadence: TScheduleCadence): cadence is TOnceCadence =>
  cadence.frequency === 'once';

/** A cadence that repeats, which is every one but a single run. */
export type TRepeatingCadence = Exclude<TScheduleCadence, TOnceCadence>;

const schedulePayload = z.object({
  name: z.string().trim().min(1).max(256),
  prompt: z.string().trim().min(1).max(SCHEDULE_PROMPT_MAX),
  agent_id: z.string().trim().min(1),
  cadence: scheduleCadenceSchema,
  timezone: z.string().min(1),
  target: z.enum(scheduleTargets).default('new'),
  targetConversationId: z.string().uuid().optional(),
  file_ids: z
    .array(z.string())
    .max(10)
    .transform((ids) => Array.from(new Set(ids)))
    .optional(),
  /**
   * Chat project each run's conversation is filed under. `null` clears the scope.
   * Ownership is checked server-side at write time and again at every fire, so a
   * deleted project disables the schedule instead of silently filing runs loose.
   */
  chatProjectId: z.string().trim().min(1).nullable().optional(),
  codeWorkspaces: codeWorkspaceDefaultsSchema.nullable().optional(),
  enabled: z.boolean().default(true),
  /**
   * Run only while every MCP server the agent uses is ready. Unset, a server that needs
   * sign-in, is unavailable or is not configured is left out of the run, and the rest of the
   * agent runs.
   */
  mcpStrict: z.boolean().optional(),
  /**
   * The last moment a repeating schedule may run; `null` clears it. It is finished once no run
   * is left before then. Ignored for a schedule that runs once.
   */
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  /**
   * The first moment a repeating schedule may run; `null` clears it. One in the past changes
   * nothing. Ignored for a schedule that runs once.
   */
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
  /**
   * How many runs a repeating schedule has before it is finished; `null` clears it. Counted from
   * when it is first set. Skipped, missed and manual runs are not counted. Ignored for a schedule
   * that runs once.
   */
  maxRuns: z.number().int().min(1).max(SCHEDULE_MAX_RUNS).nullable().optional(),
  /**
   * Client-generated key making creation idempotent across retries. Creation commits
   * the row and arms it in two writes, so a failure between them leaves the client
   * unable to tell whether anything persisted; retrying blind can produce two recurring
   * schedules. A retry carrying the same key resolves to the original row instead.
   * REQUIRED: an optional key preserves the keyless duplicate path for any client
   * that omits it, which is exactly the failure the key exists to close.
   */
  clientRequestId: z.string().trim().min(1).max(128),
  /**
   * What the owner allows the schedule to use while they are away, chosen from the offer for
   * its agent. Read only where schedule consent is on. Left out there, the schedule is created
   * needing authorization and none of its tools runs until the owner confirms.
   */
  authorization: scheduleAuthorizationSchema.optional(),
});
export const createSchedulePayloadSchema = schedulePayload.refine(
  ({ target, targetConversationId }) => (target === 'fixed') === (targetConversationId != null),
  { path: ['targetConversationId'], message: 'Invalid schedule destination' },
);
export type TCreateSchedule = z.infer<typeof createSchedulePayloadSchema>;

/** Idempotency is a property of the CREATE attempt, not of the schedule's config. */
export const updateSchedulePayloadSchema = partialWithoutDefaults(
  schedulePayload.omit({ clientRequestId: true, authorization: true }),
).extend({
  target: z.literal('new').optional(),
  targetConversationId: z.never().optional(),
  /**
   * What the owner allows the schedule to use from this edit on. An edit ends the grant the
   * schedule had; with this, the grant is made again in the same write. Read only where
   * schedule consent is on. It is not an edit by itself.
   */
  authorization: scheduleReauthorizationSchema.optional(),
  /**
   * The configRevision the client's edit was computed from (captured when the
   * dialog opened). The server fences the update on it, so a concurrent edit
   * from another tab answers 409 instead of being silently overwritten by a
   * payload rebuilt from a stale snapshot (cadence is sent whole, so the
   * server-side fresh-read fence alone cannot detect this).
   */
  expectedConfigRevision: z.number().int().min(0).optional(),
});
export type TUpdateSchedule = z.infer<typeof updateSchedulePayloadSchema>;

/** Why an occurrence was missed. `no_capacity` is said only when a full deployment was
 *  observed; everything else, a stopped server included, is `not_started`. */
export const runMissedReasons = ['no_capacity', 'not_started'] as const;
export type RunMissedReason = (typeof runMissedReasons)[number];

/** Why a run was refused as it started: its agent is gone, or its owner may not use it anymore. */
export const runRefusedReasons = ['no_access'] as const;
export type RunRefusedReason = (typeof runRefusedReasons)[number];

/** Why an occurrence did not run: missed, refused, or skipped because the one before it still waited. */
export type RunPassedReason = RunMissedReason | RunRefusedReason | 'previous_waiting';

export type TScheduleLastRun = {
  /** Set on a missed run, and on one refused as it started. */
  reason?: RunMissedReason | RunRefusedReason;
  /** Set on an interrupted run that a person stopped. */
  stopped?: true;
  conversationId?: string;
  status: ScheduleRunStatus;
  error?: string;
  mcp?: ScheduleMCPOutcome[];
  /** When the run was due. */
  scheduledFor?: string;
  firedAt: string;
};

/** What the owner of a waiting run has it do: go on without the servers, or not at all. */
export const scheduleWaitActions = ['run', 'skip'] as const;
export type ScheduleWaitAction = (typeof scheduleWaitActions)[number];

export type TScheduleMCPWait = {
  servers: string[];
  /** When the run stops waiting. */
  until: string;
  /** Set once the owner decided, until the run starts or is skipped. */
  decision?: ScheduleWaitAction;
};

export const decideScheduleWaitSchema = z.object({
  action: z.enum(scheduleWaitActions),
  /** The due run the owner saw waiting, so a late answer never decides the next one. */
  scheduledFor: z.string().datetime({ offset: true }),
});
export type TDecideScheduleWait = z.infer<typeof decideScheduleWaitSchema>;

/** The chat an agent made a schedule from, for its owner. */
export type TScheduleOrigin = { conversationId: string };

export type TSchedule = {
  hasMCPConsent?: boolean;
  /** When the tool access its owner gave it ends, unless they withdrew it or edited since. */
  accessEndsAt?: string;
  /** When that access was given, or last renewed. Sent with `accessEndsAt`. */
  accessGivenAt?: string;
  id: string;
  user: string;
  name: string;
  prompt: string;
  agent_id: string;
  cadence: TScheduleCadence;
  timezone: string;
  target: ScheduleTarget;
  targetConversationId?: string;
  file_ids?: string[];
  chatProjectId?: string | null;
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
  enabled: boolean;
  /** Runs only while every MCP server its agent uses is ready. Unset, it runs without one that is not. */
  mcpStrict?: boolean;
  disabledReason?: ScheduleDisabledReason;
  /** The last moment a repeating schedule may run. */
  endsAt?: string;
  /** The first moment a repeating schedule may run. */
  startsAt?: string;
  /** How many runs a repeating schedule has before it is finished. */
  maxRuns?: number;
  /** How many of `maxRuns` have started. Sent with it. */
  runsUsed?: number;
  /** Set once no run is left: a one-time schedule ran or was missed, or a repeating one reached
   *  its end or its number of runs. */
  finishedAt?: string;
  /** Where the schedule was made, when an agent made it from a chat. */
  origin?: TScheduleOrigin;
  /** The tools its agent asked for that the person has not turned down. */
  needs?: ToolNeeds;
  nextRunAt?: string;
  /** Set while the run due at `nextRunAt` has not started, by the server's clock. */
  waiting?: true;
  /** Set while the due run waits for MCP servers that cannot be reached. */
  mcpWait?: TScheduleMCPWait;
  lastRun?: TScheduleLastRun;
  /**
   * The occurrences generating right now. Read from their own run rows, not from
   * `lastRun`, which is projected only when a run settles, pauses or skips and is
   * deliberately withheld from a run whose schedule was edited mid-flight. This is
   * the signal a client has that a chat is on its way, and the id to fetch it by.
   * A run parked on an approval is not here: its chat was listed long ago, and the
   * rows can accumulate for as long as approvals wait.
   */
  inFlight?: Array<{ conversationId: string }>;
  runCount: number;
  failureCount: number;
  configRevision?: number;
  createdAt: string;
  updatedAt: string;
};

/** What schedules plan for one chat that they continue; empty when none does. */
export type TScheduledChat = {
  /** When the next run is planned. In the past while that run waits for its start. */
  nextRunAt?: string;
  /** Set while a run is going on. */
  running?: boolean;
};

/** One fired run in an owner's history across their schedules. */
export type TScheduleRunEntry = Omit<TScheduleRun, 'mcp' | 'droppedFileIds' | 'error'> & {
  id: string;
  /** Set on a missed or refused run, and on one skipped because the one before it still waited. */
  reason?: RunPassedReason;
  /** Set on a started run while no process has taken it yet. */
  waiting?: true;
  /** Set on an interrupted run that a person stopped. */
  stopped?: true;
};

/** A page of run history, newest first; `next` asks for the page after it. */
export type TScheduleRunHistory = { runs: TScheduleRunEntry[]; next?: string };

export type TFixedScheduleStop = {
  conversationId: string;
  stopRef: string;
  expiresAt: number;
  paused: boolean;
};

export type TFixedSchedulePause = {
  conversationId: string;
  scheduledFor: string;
  agentId: string;
  generationCreatedAt: number;
  actionId: string;
  expiresAt: number;
  payload: Agents.HumanInterruptPayload;
  approvalRef: string;
  streamRef: string;
};

export type TScheduleRun = {
  mcp?: ScheduleMCPOutcome[];
  scheduleId: string;
  scheduledFor: string;
  firedAt?: string;
  conversationId?: string;
  status: ScheduleRunStatus;
  error?: string;
  droppedFileIds?: string[];
  durationMs?: number;
};

/** Server-resolved policy the dialog must mirror. Sourced from the same
 *  per-principal `interface.schedules` resolution the write handlers and the fire
 *  path enforce, so the form can never offer a choice the server would refuse. */
export type TScheduleLimits = {
  mcpConsent?: boolean;
  codeWorkspaces?: boolean;
  fixed?: boolean;
  maxPerUser: number;
  /** Served with the list so the dialog can refuse a cadence the floor would reject
   *  rather than surfacing it as a 400 after submit. */
  minIntervalMinutes: number;
  /** Every schedule must be filed under a chat project. */
  requireProject: boolean;
  /** Operator-pinned destination project; when set it is the ONLY destination and
   *  the client must not offer a picker. */
  projectId?: string;
  /** The server fills `{{field}}` placeholders in a schedule's prompt when it runs. Absent,
   *  an older server sends the braces as written, so the dialog offers no fields. */
  placeholders?: boolean;
  /** The server runs one-time schedules. An older one refuses them, so the dialog does not
   *  offer them. */
  once?: boolean;
  /** The server knows `endsAt`. An older one drops it unseen, so the dialog does not offer it. */
  ends?: boolean;
  /** The server knows `startsAt` and `maxRuns`. An older one drops them unseen. */
  starts?: boolean;
};

/**
 * What a schedule's prompt may place, filled in when the occurrence runs, in the schedule's
 * timezone: `{{date}}` (2026-12-01), `{{time}}` (09:00), `{{weekday}}` (Monday) and
 * `{{schedule}}`, the schedule's name. Any other name stays as written.
 */
export const SCHEDULE_PLACEHOLDERS = ['date', 'time', 'weekday', 'schedule'] as const;
export type SchedulePlaceholder = (typeof SCHEDULE_PLACEHOLDERS)[number];

export type TSchedulesResponse = {
  schedules: TSchedule[];
  limits: TScheduleLimits;
};

export type TScheduleRunNowResponse = {
  scheduleId: string;
  conversationId: string;
  status: 'started';
};

/** A durable invocation receipt, not a readiness snapshot or an arbitrary tool error. */
export function isScheduleMCPAuthorizationFailure(outcome: ScheduleMCPOutcome): boolean {
  if (outcome.skipped === true) return false;
  return (
    outcome.detail === 'unattended_auth_required' ||
    (outcome.status !== 'ready' && outcome.reason != null && outcome.automaticReplay === false)
  );
}

/** Only structured schedule preflight failures may request immediate suspension. */
export function getScheduleMCPDisabledReason(
  outcomes?: ScheduleMCPOutcome[],
): 'mcp_reauth_required' | 'mcp_configuration_missing' | 'mcp_permission_denied' | undefined {
  // A server the run was started without is not a failure of the run.
  const statuses = new Set(
    outcomes?.filter((outcome) => outcome.skipped !== true).map((outcome) => outcome.status),
  );
  if (statuses.has('mcp_permission_denied')) return 'mcp_permission_denied';
  if (statuses.has('mcp_configuration_missing')) return 'mcp_configuration_missing';
  if (statuses.has('mcp_reauth_required')) return 'mcp_reauth_required';
  return undefined;
}

export const scheduleMCPOutcomeSchema = z.object({
  server: z.string(),
  /** Agent whose selected tool requires this server. Used to open the correct
   * recovery chat when the requirement belongs to a handoff or subagent. */
  agentId: z.string().optional(),
  /** Additional diagnosis; older clients ignore unknown keys and retain the known status. */
  detail: z.enum(['unattended_auth_required']).optional(),
  /** The sign-in was not started, because the server's sign-in provider could not be confirmed.
   *  Signing in again does not help until an administrator allows the provider. */
  signInRefused: z.literal(true).optional(),
  /** The server needs the owner's background sign-in, and there is none. */
  signedOut: z.literal(true).optional(),
  reason: runGrantFailureReasonSchema.optional(),
  recovery: z.enum(['authorize', 'configure', 'restore_permission', 'retry_later']).optional(),
  automaticReplay: z.literal(false).optional(),
  /**
   * The server was not ready and the run was started without it, as its schedule allows
   * (`mcpStrict` unset). The status says why. It is a note for the owner, not a denial:
   * it neither fails the run nor suspends the schedule.
   */
  skipped: z.literal(true).optional(),
  status: z.enum([
    'ready',
    'mcp_reauth_required',
    'mcp_configuration_missing',
    'mcp_permission_denied',
    'mcp_unavailable',
  ]),
});
export type ScheduleMCPOutcome = z.infer<typeof scheduleMCPOutcomeSchema>;
export type ScheduleMCPStatus = ScheduleMCPOutcome['status'];

export function readScheduleMCPOutcomes(error?: string): ScheduleMCPOutcome[] {
  if (
    !error ||
    !/^mcp_(reauth_required|configuration_missing|permission_denied|unavailable): \[/.test(error)
  )
    return [];
  try {
    const result = scheduleMCPOutcomeSchema
      .array()
      .safeParse(JSON.parse(error.slice(error.indexOf(': ') + 2)));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

/** Verified generation evidence only; never infer authorization from this projection. */
export function readScheduleMCPReceipts(error?: string): ScheduleMCPOutcome[] {
  return readScheduleMCPOutcomes(error).filter(isScheduleMCPAuthorizationFailure);
}
export function mergeScheduleMCPReceipts(
  ...groups: readonly ScheduleMCPOutcome[][]
): ScheduleMCPOutcome[] {
  const merged = new Map<string, ScheduleMCPOutcome>();
  for (const group of groups)
    for (const outcome of group) {
      const key = JSON.stringify([
        outcome.server,
        outcome.agentId,
        outcome.status,
        outcome.reason,
        outcome.recovery,
        outcome.detail,
        outcome.automaticReplay,
        outcome.skipped,
      ]);
      merged.set(key, outcome);
    }
  return Array.from(merged.values());
}
export interface ScheduleMCPReceiptProjection {
  status:
    | 'success'
    | 'error'
    | 'missed'
    | 'requires_action'
    | 'interrupted'
    | 'skipped_balance'
    | 'skipped_overlap';
  error?: string;
  mcp?: ScheduleMCPOutcome[];
}
/** A known denial dominates every ending, including paused and interrupted recovery. */
export function projectScheduleMCPReceipt<S extends ScheduleMCPReceiptProjection['status']>(
  outcome: Omit<ScheduleMCPReceiptProjection, 'status'> & { status: S },
  ...receipts: readonly ScheduleMCPOutcome[][]
): Omit<ScheduleMCPReceiptProjection, 'status'> & { status: S | 'error' } {
  const mcp = mergeScheduleMCPReceipts(outcome.mcp ?? [], ...receipts);
  const denied = mcp.some(isScheduleMCPAuthorizationFailure);
  if (!denied) return { ...outcome, ...(mcp.length > 0 && { mcp }) };
  return {
    status: 'error',
    mcp,
    error: `${getScheduleMCPDisabledReason(mcp) ?? 'mcp_unavailable'}: ${JSON.stringify(mcp)}`,
  };
}
