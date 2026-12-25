import { z } from 'zod';
import type { CodeWorkspaceSelection } from '../code/workspace';
import type { Agents } from './agents';
import {
  scheduleAuthorizationSchema,
  runGrantFailureReasonSchema,
  scheduleReauthorizationSchema,
} from './runGrant';
import { codeWorkspaceDefaultsSchema } from '../code/workspace';
import { partialWithoutDefaults } from '../zod';

/** Cadences the dialog builds from structured pickers (hour, minute, weekday). */
export const scheduleStructuredFrequencies = ['hourly', 'daily', 'weekdays', 'weekly'] as const;
export type ScheduleStructuredFrequency = (typeof scheduleStructuredFrequencies)[number];

export const scheduleFrequencies = [...scheduleStructuredFrequencies, 'cron'] as const;
export type ScheduleFrequency = (typeof scheduleFrequencies)[number];

/** Bounds a stored expression. Generous for five fields, because each one can hold a
 *  list: an every-minute-of-the-hour cadence spelled out runs past two hundred chars. */
export const SCHEDULE_CRON_MAX_LENGTH = 256;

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
  | 'sign_in_required';

export type ScheduleRunStatus =
  | 'started'
  | 'requires_action'
  | 'success'
  | 'error'
  | 'interrupted'
  | 'skipped_overlap'
  | 'skipped_balance'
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

export const scheduleCadenceSchema = z.discriminatedUnion('frequency', [
  structuredCadenceSchema,
  cronCadenceSchema,
]);
export type TScheduleCadence = z.infer<typeof scheduleCadenceSchema>;

export const isCronCadence = (cadence: TScheduleCadence): cadence is TCronCadence =>
  cadence.frequency === 'cron';

const schedulePayload = z.object({
  name: z.string().trim().min(1).max(256),
  prompt: z.string().trim().min(1).max(32000),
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

export type TScheduleLastRun = {
  /** Set on a missed run. */
  reason?: RunMissedReason;
  conversationId?: string;
  status: ScheduleRunStatus;
  error?: string;
  mcp?: ScheduleMCPOutcome[];
  firedAt: string;
};

export type TSchedule = {
  hasMCPConsent?: boolean;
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
  nextRunAt?: string;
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

/** One fired run in an owner's history across their schedules. */
export type TScheduleRunEntry = Omit<TScheduleRun, 'mcp' | 'droppedFileIds' | 'error'> & {
  id: string;
  /** Set on a missed run. */
  reason?: RunMissedReason;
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
