import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  grantChoice,
  localInstant,
  simplifyCron,
  cadenceToCron,
  CREATE_SCHEDULE,
  LIST_SCHEDULES,
  ONCE_MAX_DAYS,
  CANCEL_SCHEDULE,
  PermissionTypes,
  nextRunInstants,
  toolNeedsSchema,
  createSchedulePayloadSchema,
} from 'librechat-data-provider';
import type { ScheduleMethods, ISchedule } from '@librechat/data-schemas';
import type { TCreateSchedule } from 'librechat-data-provider';
import type { AutomationTools, Refused, Reply, ToolRun } from '~/agents/automations/toolkit';
import type { AutomationLimits } from '~/agents/automations/settings';
import type { ApprovalJobs } from '~/agents/automations/access';
import type { ScheduleDeleteResult } from './types';
import type { ScheduleWriter } from './write';
import {
  createAutomationTools,
  defineTool,
  refuse,
  READ,
  WRITE,
} from '~/agents/automations/toolkit';
import { onceAt, isValidTimezone, isValidCronExpression, cadenceIntervalMinutes } from './cadence';
import { resolveScheduleToolLimits } from '~/agents/automations/settings';
import { openNeeds, readApproval } from '~/agents/automations/access';
import { SCHEDULE_FAMILY } from '~/agents/automations/approval';
import { scheduleWriteBlock } from './readiness';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Finished ones stay in Automations for weeks; a model needs only the latest. */
const LISTED = 25;
const PROMPT_PREVIEW = 200;

const createSchema = z
  .object({
    name: z.string().describe('Short title'),
    prompt: z
      .string()
      .describe(
        'What to do at that time. The run sees nothing of this chat unless `where` is this_chat, so include all it needs.',
      ),
    in_minutes: z.number().int().optional().describe('Run once, this many minutes from now'),
    at: z.string().optional().describe('Run once at this local time, YYYY-MM-DDTHH:MM'),
    cron: z.string().optional().describe('Repeat: five-field cron expression, local time'),
    from: z.string().optional().describe('With `cron`: the first local time it may run'),
    until: z.string().optional().describe('With `cron`: the last local time it may run'),
    max_runs: z.number().int().min(1).optional().describe('With `cron`: stop after this many runs'),
    timezone: z.string().optional().describe("IANA zone of the times. Default: the person's"),
    where: z
      .enum(['new_chat', 'this_chat'])
      .optional()
      .describe('Where the results go. Default new_chat, one for each run'),
    needs: toolNeedsSchema
      .optional()
      .describe(
        'The few tools the runs need, by the names you call them by, and why in one short sentence. The person decides on the card; naming them allows nothing',
      ),
  })
  .strict();
const listSchema = z.object({}).strict();
const cancelSchema = z.object({ id: z.string() }).strict();

export interface ScheduleToolDeps {
  writer: Pick<ScheduleWriter, 'create'>;
  methods: Pick<
    ScheduleMethods,
    'getSchedulesByUser' | 'getScheduleById' | 'getScheduleByClientRequestId'
  >;
  deleteSchedule: (id: string, userId: string) => Promise<ScheduleDeleteResult>;
  jobs: ApprovalJobs;
  /** The address of the app, for links into Automations. */
  clientUrl?: string;
}

type ScheduleToolRun = ToolRun<AutomationLimits>;

const zoneOf = ({ timezone }: ScheduleToolRun): string =>
  timezone != null && isValidTimezone(timezone) ? timezone : 'UTC';

const showTime = (at: Date, timezone: string): string =>
  `${at.toLocaleString('sv-SE', { timeZone: timezone }).slice(0, 16)} ${timezone}`;

/** A time as the tool takes it: the zone's local time, or an instant that names its offset. */
function readTime(text: string, timezone: string): Date | null {
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(text.trim());
  if (local) return localInstant(`${local[1]}T${local[2]}`, timezone);
  const parsed = z.string().datetime({ offset: true }).safeParse(text.trim());
  return parsed.success ? new Date(parsed.data) : null;
}

type CreateArgs = z.output<typeof createSchema>;

/** When the arguments ask it to run, held against the limits of the tool. */
function readTiming(
  args: CreateArgs,
  timezone: string,
  limits: AutomationLimits,
): Pick<TCreateSchedule, 'cadence' | 'startsAt' | 'endsAt' | 'maxRuns'> | Refused {
  const { in_minutes: minutes, at, cron, from, until, max_runs: maxRuns } = args;
  if ([minutes, at, cron].filter((value) => value != null).length !== 1) {
    return refuse('one_time_needed', 'Give exactly one of `in_minutes`, `at` and `cron`.');
  }
  if (until != null && cron == null) {
    return refuse('until_without_cron', '`until` only goes with `cron`.');
  }
  if ((from != null || maxRuns != null) && cron == null) {
    return refuse('repeat_only', '`from` and `max_runs` only go with `cron`.');
  }
  const now = Date.now();
  const clock = `It is now ${showTime(new Date(now), timezone)}.`;
  const horizon = limits.maxDays == null ? undefined : new Date(now + limits.maxDays * DAY_MS);
  const tooFar =
    horizon &&
    refuse(
      'too_far_ahead',
      `Runs may be at most ${limits.maxDays} days ahead here, so until ${showTime(horizon, timezone)}.`,
    );
  if (cron == null) {
    const time =
      minutes != null ? new Date(now + minutes * MINUTE_MS) : readTime(at ?? '', timezone);
    if (time == null || Number.isNaN(time.getTime())) {
      return refuse('invalid_time', `\`at\` must be a real time like 2026-01-31T09:00. ${clock}`);
    }
    if (time.getTime() <= now) return refuse('time_passed', `That time has passed. ${clock}`);
    if (horizon && time > horizon && tooFar) return tooFar;
    return { cadence: { frequency: 'once', at: time.toISOString() } };
  }

  if (!isValidCronExpression(cron.trim(), timezone)) {
    return refuse('invalid_cron', '`cron` must be a five-field cron expression that can occur.');
  }
  const cadence = simplifyCron(cron);
  if (cadenceIntervalMinutes(cadence, timezone) < limits.minIntervalMinutes) {
    return refuse(
      'interval_too_short',
      `Runs must be at least ${limits.minIntervalMinutes} minutes apart here.`,
    );
  }
  const start = from == null ? undefined : readTime(from, timezone);
  if (start === null) {
    return refuse('invalid_time', `\`from\` must be a real time like 2026-01-31T09:00. ${clock}`);
  }
  if (start && horizon && start >= horizon) {
    return refuse(
      'start_after_end',
      `\`from\` must be before ${showTime(horizon, timezone)}, since runs may be at most ${limits.maxDays} days ahead here.`,
    );
  }
  const rest = { cadence, startsAt: start?.toISOString(), maxRuns };
  if (until == null) {
    const [first] = nextRunInstants(cadence, timezone, 1, start);
    if (horizon && first > horizon && tooFar) return tooFar;
    return { ...rest, endsAt: horizon?.toISOString() };
  }
  const end = readTime(until, timezone);
  if (end == null || Number.isNaN(end.getTime())) {
    return refuse('invalid_time', `\`until\` must be a real time like 2026-01-31T09:00. ${clock}`);
  }
  if (horizon && end > horizon && tooFar) return tooFar;
  return { ...rest, endsAt: end.toISOString() };
}

const linkTo = ({ clientUrl }: ScheduleToolDeps, id: string): string =>
  `${(clientUrl ?? '').replace(/\/+$/, '')}/workspace/automations/activity?schedule=${encodeURIComponent(id)}`;

function stateOf(schedule: ISchedule): string {
  if (schedule.disabledReason === 'missed') return 'missed';
  if (schedule.finishedAt != null) return 'finished';
  if (schedule.enabled) return 'active';
  return schedule.disabledReason ? `turned off: ${schedule.disabledReason}` : 'paused';
}

/** Where the results go, for an agent that speaks in the chat `current`. */
function placeOf(
  { target, targetConversationId, cadence }: ISchedule,
  current: string | undefined,
): string {
  if (target === 'fixed') {
    return targetConversationId === current ? 'this chat' : 'one existing chat';
  }
  return onceAt(cadence) ? 'a new chat' : 'a new chat for each run';
}

function describe(
  deps: ScheduleToolDeps,
  schedule: ISchedule,
  current: string | undefined,
): Record<string, unknown> {
  const { timezone, nextRunAt, startsAt, endsAt, maxRuns, runsUsed, lastRun } = schedule;
  const once = onceAt(schedule.cadence);
  const time = (at: Date) => showTime(new Date(at), timezone);
  return {
    id: schedule.id,
    name: schedule.name,
    state: stateOf(schedule),
    ...(once ? { runs_once_at: time(once) } : { cron: cadenceToCron(schedule.cadence) }),
    ...(!once && nextRunAt && { next_run: time(nextRunAt) }),
    ...(startsAt && { from: time(startsAt) }),
    ...(endsAt && { until: time(endsAt) }),
    ...(maxRuns != null && { runs: `${runsUsed ?? 0} of ${maxRuns}` }),
    ...(lastRun && {
      last_run: `${lastRun.stopped ? 'stopped by a person' : lastRun.status}, ${time(lastRun.firedAt)}`,
    }),
    where: placeOf(schedule, current),
    link: linkTo(deps, schedule.id),
  };
}

const BLOCKED: Record<NonNullable<ReturnType<typeof scheduleWriteBlock>>, string> = {
  clustered: 'Schedules cannot be created on this server.',
  starting: 'The server is still starting. Try again in a minute.',
  unavailable: 'Schedules do not run on this server at the moment.',
};

const ACCESS_CHANGED =
  'The tools or their access changed after the person was asked. Nothing was scheduled. Ask again.';

/** What a refusal of the schedule service means to a person in a chat. */
const REFUSALS: Partial<Record<string, string>> = {
  fixed_schedule_disabled: 'This server runs schedules in new chats only. Use new_chat.',
  fixed_schedule_target_unavailable:
    'This chat cannot take scheduled runs, for example because it is new or temporary. Use new_chat.',
  mcp_unavailable: 'A tool server of this agent cannot be reached at the moment. Try again later.',
  mcp_reauth_required: 'The person has to connect a tool server of this agent again first.',
  sign_in_required: 'The person has to sign in again before schedules can run for them.',
  agent_not_accessible: 'The person has no access to this agent, so it cannot run for them.',
  time_passed: 'No run would take place before then. Give a later time.',
  start_after_end: '`from` must be before `until`, or before the last day schedules may run here.',
  too_far_ahead: `One run can be at most ${ONCE_MAX_DAYS} days ahead.`,
  chat_limit_reached:
    'This chat has as many unfinished schedules as it may have. Cancel one first.',
  project_required: 'Schedules must go into a project here, which is chosen in Automations.',
  consent_unavailable: ACCESS_CHANGED,
  consent_forbidden: ACCESS_CHANGED,
  consent_changed: ACCESS_CHANGED,
  consent_invalid: ACCESS_CHANGED,
};

const CHANNEL_CHAT = refuse(
  'channel_chat',
  'This chat runs in Slack or Discord, and results of scheduled runs cannot go there yet. Use new_chat, which puts them in LibreChat.',
);
const IN_LIBRECHAT =
  'The results will appear in LibreChat, not in this Slack or Discord chat. Tell the person so.';

async function create(
  deps: ScheduleToolDeps,
  run: ScheduleToolRun,
  args: CreateArgs,
): Promise<Reply> {
  const { user, agentId, limits, conversationId, key, inChannel } = run;
  const blocked = scheduleWriteBlock(run);
  if (blocked) return refuse('unavailable', BLOCKED[blocked]);
  if (!conversationId) return refuse('no_chat', 'This run belongs to no chat.');
  const timezone = args.timezone ?? zoneOf(run);
  if (!isValidTimezone(timezone)) {
    return refuse('invalid_timezone', '`timezone` must be an IANA zone like Europe/Berlin.');
  }
  /**
   * A resumed run executes a call again, and "in two hours" is another moment by then, so the
   * first attempt's schedule is found by its key and not by what it would be made of now.
   */
  const clientRequestId = `tool_${key ?? randomUUID()}`;
  const made = key && (await deps.methods.getScheduleByClientRequestId(user.id, clientRequestId));
  const answer = (schedule: ISchedule) => ({
    created: describe(deps, schedule, conversationId),
    /** Nothing sends the answer of a scheduled run to a channel yet. */
    ...(inChannel && { note: IN_LIBRECHAT }),
  });
  if (made && made.deleting !== true) return answer(made);
  if (inChannel && args.where === 'this_chat') return CHANNEL_CHAT;

  const timing = readTiming(args, timezone, limits);
  if ('error' in timing) return timing;
  const access = (await readApproval(deps.jobs, run))?.access;
  const picked = grantChoice(access);
  const { expectedRevision: _none, ...authorization } = picked ?? {};
  const payload = createSchedulePayloadSchema.safeParse({
    ...timing,
    timezone,
    clientRequestId,
    name: args.name,
    prompt: args.prompt,
    agent_id: agentId,
    ...(args.where === 'this_chat' && { target: 'fixed', targetConversationId: conversationId }),
    ...(picked && { authorization }),
  });
  if (!payload.success) {
    const fields = payload.error.issues.map(({ path }) => path.join('.')).join(', ');
    return refuse('invalid_arguments', `Not accepted: ${fields}.`);
  }
  const signal = run.signal ?? new AbortController().signal;
  const { maxPerChat } = limits;
  const result = await deps.writer.create({ user }, payload.data, signal, {
    conversationId,
    maxPerChat,
    needs: openNeeds(args.needs, access),
    toolless: access === 'none',
  });
  if (!result.ok) {
    const { code, body } = result.error;
    return refuse(code, REFUSALS[code] ?? body.error ?? 'The schedule was not created.');
  }
  const { schedule, limits: service } = result.value;
  const needsPermission =
    service.mcpConsent?.enabled === true &&
    schedule.mcpConsentRequired === true &&
    schedule.mcpConsent == null;
  return {
    ...answer(schedule),
    ...(access != null && {
      in_those_runs:
        access === 'none'
          ? 'You can use no tools. The person chose so.'
          : 'You can use only the tools the person allowed on the card. Tell them if the task needs more.',
    }),
    ...(needsPermission &&
      access == null && {
        needs_permission:
          'The agent may use no tools in these runs until the person allows them. Ask them to open the link and confirm.',
      }),
  };
}

/**
 * Whether the run may speak of a schedule: one of its agent, and where others can read the
 * answer only one that was made in this chat. The rest is the person's own business.
 */
function isInReach(
  { isShared, agentId, conversationId }: ScheduleToolRun,
  schedule: ISchedule,
): boolean {
  if (schedule.agent_id !== agentId) return false;
  if (!isShared) return true;
  return conversationId != null && schedule.origin?.conversationId === conversationId;
}

async function list(deps: ScheduleToolDeps, run: ScheduleToolRun): Promise<Reply> {
  const schedules = (await deps.methods.getSchedulesByUser(run.user.id))
    .filter((schedule) => isInReach(run, schedule))
    .sort(
      (a, b) =>
        Number(a.finishedAt != null) - Number(b.finishedAt != null) ||
        Number(b.createdAt) - Number(a.createdAt),
    );
  return {
    now: showTime(new Date(), zoneOf(run)),
    schedules: schedules.slice(0, LISTED).map((schedule) => ({
      ...describe(deps, schedule, run.conversationId),
      prompt: schedule.prompt.slice(0, PROMPT_PREVIEW),
      ...(schedule.origin == null && { made_by: 'the person, who manages it in Automations' }),
    })),
    ...(schedules.length > LISTED && { not_shown: schedules.length - LISTED }),
    ...(run.isShared && {
      note: 'Others can read this chat, so only schedules made in it are listed. The person sees all of them in Automations.',
    }),
    ...(run.noCreate && { cannot_create: run.noCreate }),
  };
}

async function cancel(
  deps: ScheduleToolDeps,
  run: ScheduleToolRun,
  { id }: z.output<typeof cancelSchema>,
): Promise<Reply> {
  const { id: userId } = run.user;
  const schedule = await deps.methods.getScheduleById(id, userId);
  if (schedule == null || !isInReach(run, schedule)) {
    return refuse('not_found', 'You have no schedule with this id. `list_schedules` shows them.');
  }
  if (schedule.origin == null) {
    return refuse(
      'made_by_person',
      `The person made this schedule and removes it in Automations: ${linkTo(deps, id)}`,
    );
  }
  if (run.scheduleId === id) {
    return refuse('running_now', 'This run belongs to that schedule, so it cannot remove it.');
  }
  run.signal?.throwIfAborted();
  const outcome = await deps.deleteSchedule(id, userId);
  if (outcome === 'not_found') return refuse('not_found', 'The schedule is gone already.');
  return {
    cancelled: { id, name: schedule.name },
    ...(outcome !== 'deleted' && { note: 'A run that had started may still finish.' }),
  };
}

const tools: AutomationTools<ScheduleToolDeps> = createAutomationTools<
  ScheduleToolDeps,
  AutomationLimits
>({
  family: SCHEDULE_FAMILY,
  permissionType: PermissionTypes.SCHEDULES,
  list: LIST_SCHEDULES,
  tools: [
    defineTool(SCHEDULE_FAMILY, {
      name: CREATE_SCHEDULE,
      schema: createSchema,
      permissions: WRITE,
      run: create,
    }),
    defineTool(SCHEDULE_FAMILY, {
      name: LIST_SCHEDULES,
      schema: listSchema,
      permissions: READ,
      run: list,
    }),
    defineTool(SCHEDULE_FAMILY, {
      name: CANCEL_SCHEDULE,
      schema: cancelSchema,
      permissions: WRITE,
      run: cancel,
    }),
  ],
  limits: (config, agent) => resolveScheduleToolLimits(config?.endpoints?.agents?.schedule, agent),
  words: {
    unattended: 'A scheduled or event-started run may create no schedules.',
    delegated: 'A delegated API key may not create schedules. Create the schedule in Automations.',
    blocked: 'Creating a schedule needs approval, and approvals are turned off on this server.',
    role: "The person's role may not create schedules.",
    nobody:
      'Creating a schedule asks the person first, which this kind of chat cannot do. They can create it in Automations, or an administrator can allow it.',
  },
});

export const registerScheduleTools: AutomationTools<ScheduleToolDeps>['register'] = tools.register;
export const createScheduleCaller: AutomationTools<ScheduleToolDeps>['createCaller'] =
  tools.createCaller;
export const createScheduleToolResolver: AutomationTools<ScheduleToolDeps>['createResolver'] =
  tools.createResolver;
