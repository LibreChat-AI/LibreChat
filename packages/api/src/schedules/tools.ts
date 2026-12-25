import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import {
  Permissions,
  localInstant,
  simplifyCron,
  cadenceToCron,
  CREATE_SCHEDULE,
  LIST_SCHEDULES,
  ONCE_MAX_DAYS,
  CANCEL_SCHEDULE,
  PermissionTypes,
  AgentCapabilities,
  createSchedulePayloadSchema,
} from 'librechat-data-provider';
import type { ScheduleMethods, AppConfig, ISchedule } from '@librechat/data-schemas';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { Agent, TScheduleCadence } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AutomationLimits } from '~/agents/automations/settings';
import type { CheckAccessParams } from '~/middleware/access';
import type { RunRequest } from '~/agents/authority/pause';
import type { ScheduleDeleteResult } from './types';
import type { ScheduleWriter } from './write';
import type { ServerRequest } from '~/types';
import { onceAt, isValidTimezone, isValidCronExpression, cadenceIntervalMinutes } from './cadence';
import { resolveScheduleToolLimits } from '~/agents/automations/settings';
import { SCHEDULE_TOOL_DESCRIPTIONS, isScheduleTool } from './names';
import { checkAccessWithRequestCache } from '~/middleware/access';
import { scheduleApproval } from '~/agents/automations/approval';
import { startedUnasked } from '~/agents/authority/pause';
import { readRuntime } from '~/exhibit/tools/register';
import { readScheduleId } from '~/agents/chat/origin';
import { hasOtherReaders } from '~/agents/chat/state';
import { getSafeErrorMetadata } from '~/utils/errors';
import { toToolParameters } from '~/tools/schema';
import { scheduleWriteBlock } from './readiness';

const MINUTE_MS = 60_000;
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
    timezone: z.string().optional().describe("IANA zone of the times. Default: the person's"),
    where: z
      .enum(['new_chat', 'this_chat'])
      .optional()
      .describe('Where the results go. Default new_chat, one for each run'),
  })
  .strict();
const listSchema = z.object({}).strict();
const cancelSchema = z.object({ id: z.string() }).strict();

/** Why a tool did not do what it was asked, as a code and a sentence for the person. */
interface Refused {
  error: { code: string; message: string };
}
const refuse = (code: string, message: string): Refused => ({ error: { code, message } });

type Reply = Refused | Record<string, unknown>;

export interface ScheduleToolDeps {
  writer: Pick<ScheduleWriter, 'create'>;
  methods: Pick<
    ScheduleMethods,
    'getSchedulesByUser' | 'getScheduleById' | 'getScheduleByClientRequestId'
  >;
  deleteSchedule: (id: string, userId: string) => Promise<ScheduleDeleteResult>;
  /** The address of the app, for links into Automations. */
  clientUrl?: string;
}

interface ScheduleToolRun {
  req: ServerRequest;
  userId: string;
  agentId: string;
  limits: AutomationLimits;
  /** Recognises a call that a resumed run executes again. */
  key?: string;
  conversationId?: string;
  signal?: AbortSignal;
  /** Why this run may create none, when it may not. */
  noCreate?: Refused['error'];
}

const zoneOf = ({ body }: ServerRequest): string => {
  const timezone = body?.timezone;
  return typeof timezone === 'string' && isValidTimezone(timezone) ? timezone : 'UTC';
};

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

/** The cadence the arguments ask for, held against the limits of the tool. */
function readCadence(
  args: CreateArgs,
  timezone: string,
  limits: AutomationLimits,
): { cadence: TScheduleCadence } | Refused {
  const { in_minutes: minutes, at, cron } = args;
  if ([minutes, at, cron].filter((value) => value != null).length !== 1) {
    return refuse('one_time_needed', 'Give exactly one of `in_minutes`, `at` and `cron`.');
  }
  if (cron == null) {
    const now = Date.now();
    const clock = `It is now ${showTime(new Date(now), timezone)}.`;
    const time =
      minutes != null ? new Date(now + minutes * MINUTE_MS) : readTime(at ?? '', timezone);
    if (time == null || Number.isNaN(time.getTime())) {
      return refuse('invalid_time', `\`at\` must be a real time like 2026-01-31T09:00. ${clock}`);
    }
    if (time.getTime() <= now) return refuse('time_passed', `That time has passed. ${clock}`);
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
  return { cadence };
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
  const { timezone, nextRunAt, lastRun } = schedule;
  const once = onceAt(schedule.cadence);
  const time = (at: Date) => showTime(new Date(at), timezone);
  return {
    id: schedule.id,
    name: schedule.name,
    state: stateOf(schedule),
    ...(once ? { runs_once_at: time(once) } : { cron: cadenceToCron(schedule.cadence) }),
    ...(!once && nextRunAt && { next_run: time(nextRunAt) }),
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

/** What a refusal of the schedule service means to a person in a chat. */
const REFUSALS: Partial<Record<string, string>> = {
  fixed_schedule_disabled: 'This server runs schedules in new chats only. Use new_chat.',
  fixed_schedule_target_unavailable:
    'This chat cannot take scheduled runs, for example because it is new or temporary. Use new_chat.',
  mcp_unavailable: 'A tool server of this agent cannot be reached at the moment. Try again later.',
  mcp_reauth_required: 'The person has to connect a tool server of this agent again first.',
  sign_in_required: 'The person has to sign in again before schedules can run for them.',
  agent_not_accessible: 'The person has no access to this agent, so it cannot run for them.',
  too_far_ahead: `One run can be at most ${ONCE_MAX_DAYS} days ahead.`,
  chat_limit_reached:
    'This chat has as many unfinished schedules as it may have. Cancel one first.',
  project_required: 'Schedules must go into a project here, which is chosen in Automations.',
};

async function create(
  deps: ScheduleToolDeps,
  run: ScheduleToolRun,
  args: CreateArgs,
): Promise<Reply> {
  const { req, userId, agentId, limits, conversationId, key } = run;
  const blocked = scheduleWriteBlock(req);
  if (blocked) return refuse('unavailable', BLOCKED[blocked]);
  if (!conversationId) return refuse('no_chat', 'This run belongs to no chat.');
  const timezone = args.timezone ?? zoneOf(req);
  if (!isValidTimezone(timezone)) {
    return refuse('invalid_timezone', '`timezone` must be an IANA zone like Europe/Berlin.');
  }
  /**
   * A resumed run executes a call again, and "in two hours" is another moment by then, so the
   * first attempt's schedule is found by its key and not by what it would be made of now.
   */
  const clientRequestId = `tool_${key ?? randomUUID()}`;
  const made = key && (await deps.methods.getScheduleByClientRequestId(userId, clientRequestId));
  if (made && made.deleting !== true) return { created: describe(deps, made, conversationId) };

  const timing = readCadence(args, timezone, limits);
  if ('error' in timing) return timing;
  const payload = createSchedulePayloadSchema.safeParse({
    ...timing,
    timezone,
    clientRequestId,
    name: args.name,
    prompt: args.prompt,
    agent_id: agentId,
    ...(args.where === 'this_chat' && { target: 'fixed', targetConversationId: conversationId }),
  });
  if (!payload.success) {
    const fields = payload.error.issues.map(({ path }) => path.join('.')).join(', ');
    return refuse('invalid_arguments', `Not accepted: ${fields}.`);
  }
  const signal = run.signal ?? new AbortController().signal;
  const { maxPerChat } = limits;
  const result = await deps.writer.create(req, payload.data, signal, {
    conversationId,
    maxPerChat,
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
    created: describe(deps, schedule, conversationId),
    ...(needsPermission && {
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
  { req, agentId, conversationId }: ScheduleToolRun,
  schedule: ISchedule,
): boolean {
  if (schedule.agent_id !== agentId) return false;
  if (!hasOtherReaders(req)) return true;
  return conversationId != null && schedule.origin?.conversationId === conversationId;
}

async function list(deps: ScheduleToolDeps, run: ScheduleToolRun): Promise<Reply> {
  const schedules = (await deps.methods.getSchedulesByUser(run.userId))
    .filter((schedule) => isInReach(run, schedule))
    .sort(
      (a, b) =>
        Number(a.finishedAt != null) - Number(b.finishedAt != null) ||
        Number(b.createdAt) - Number(a.createdAt),
    );
  return {
    now: showTime(new Date(), zoneOf(run.req)),
    schedules: schedules.slice(0, LISTED).map((schedule) => ({
      ...describe(deps, schedule, run.conversationId),
      prompt: schedule.prompt.slice(0, PROMPT_PREVIEW),
      ...(schedule.origin == null && { made_by: 'the person, who manages it in Automations' }),
    })),
    ...(schedules.length > LISTED && { not_shown: schedules.length - LISTED }),
    ...(hasOtherReaders(run.req) && {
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
  const { req, userId } = run;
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
  if (readScheduleId(req) === id) {
    return refuse('running_now', 'This run belongs to that schedule, so it cannot remove it.');
  }
  const outcome = await deps.deleteSchedule(id, userId);
  if (outcome === 'not_found') return refuse('not_found', 'The schedule is gone already.');
  return {
    cancelled: { id, name: schedule.name },
    ...(outcome !== 'deleted' && { note: 'A run that had started may still finish.' }),
  };
}

interface ScheduleToolSpec {
  definition: LCTool;
  permissions: Permissions[];
  create: (deps: ScheduleToolDeps, runOf: RunOf) => StructuredToolInterface;
}
type RunOf = (runtime: unknown, input: unknown) => ScheduleToolRun;

/** Keeps the schema, the arguments of `run` and the definition the model sees in step. */
function define<S extends z.ZodObject>(spec: {
  name: string;
  schema: S;
  permissions: Permissions[];
  run: (deps: ScheduleToolDeps, run: ScheduleToolRun, args: z.output<S>) => Promise<Reply>;
}): ScheduleToolSpec {
  const { name, schema, permissions, run } = spec;
  const description = SCHEDULE_TOOL_DESCRIPTIONS[name];
  return {
    permissions,
    definition: {
      name,
      description,
      parameters: toToolParameters(schema) as LCTool['parameters'],
      /** A call from code would pass by the question the person is asked. */
      allowed_callers: ['direct'],
    },
    create: (deps, runOf) =>
      tool(
        async (input: z.output<S>, runtime) => {
          try {
            return JSON.stringify(await run(deps, runOf(runtime, input), input));
          } catch (error) {
            logger.error(`[schedules] ${name} failed`, getSafeErrorMetadata(error));
            return JSON.stringify(refuse('unavailable', 'Something went wrong. Try again later.'));
          }
        },
        { name, description, schema },
      ),
  };
}

const WRITE = [Permissions.USE, Permissions.CREATE];
const SPECS: ReadonlyMap<string, ScheduleToolSpec> = new Map(
  [
    define({
      name: CREATE_SCHEDULE,
      schema: createSchema,
      permissions: WRITE,
      run: create,
    }),
    define({
      name: LIST_SCHEDULES,
      schema: listSchema,
      permissions: [Permissions.USE],
      run: list,
    }),
    define({
      name: CANCEL_SCHEDULE,
      schema: cancelSchema,
      permissions: WRITE,
      run: cancel,
    }),
  ].map((spec) => [spec.definition.name, spec]),
);

const agentsConfig = (config: AppConfig | undefined) => config?.endpoints?.agents;

/** Why a run may create no schedule, or undefined where only a missing card can stop it. */
function findObstacle(
  config: AppConfig | undefined,
  req: RunRequest | undefined,
): Refused['error'] | undefined {
  const agents = agentsConfig(config);
  const approval = scheduleApproval(agents?.toolApproval);
  if (startedUnasked(req) && (agents?.schedule?.unattended !== true || approval !== 'allow')) {
    return refuse('unattended_run', 'A scheduled or event-started run may create no schedules.')
      .error;
  }
  return approval === 'blocked'
    ? refuse(
        'approval_off',
        'Creating a schedule needs approval, and approvals are turned off on this server.',
      ).error
    : undefined;
}

type RoleAccess = Pick<CheckAccessParams, 'getRoleByName'> & {
  req?: object;
  user?: CheckAccessParams['user'] | null;
};

/** A check that fails to run offers nothing. */
async function isAllowed(access: RoleAccess, permissions: Permissions[]): Promise<boolean> {
  const { req, user, getRoleByName } = access;
  if (!user) return false;
  try {
    const permissionType = PermissionTypes.SCHEDULES;
    return await checkAccessWithRequestCache({
      req,
      user,
      permissionType,
      permissions,
      getRoleByName,
    });
  } catch (error) {
    logger.error('[schedules] Role permission check failed', getSafeErrorMetadata(error));
    return false;
  }
}

/** Whether this request's run may be offered a tool, apart from the person's role. */
function mayOffer(
  name: string,
  config: AppConfig | undefined,
  req: RunRequest | undefined,
): boolean {
  if (name === CREATE_SCHEDULE) return findObstacle(config, req) == null;
  return (
    name !== CANCEL_SCHEDULE ||
    !startedUnasked(req) ||
    agentsConfig(config)?.schedule?.unattended === true
  );
}

/**
 * Expands the marker into the tools this run may use. A name that is already taken stays with
 * its owner; `toolNames` lists what was added, so that options set on the marker apply to
 * these tools and to no other of the same name.
 */
export async function registerScheduleTools({
  toolRegistry,
  toolDefinitions = [],
  config,
  req,
  ...access
}: Omit<RoleAccess, 'req'> & {
  req?: RunRequest;
  config?: AppConfig;
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
}): Promise<{ toolDefinitions: LCTool[]; toolNames: string[] }> {
  const taken = new Set(toolDefinitions.map(({ name }) => name));
  const added: LCTool[] = [];
  for (const [name, { definition, permissions }] of SPECS) {
    if (taken.has(name) || toolRegistry?.has(name) === true) continue;
    if (!mayOffer(name, config, req)) continue;
    /** One after another: the first read of a role may create it, and a second would collide. */
    if (!(await isAllowed({ ...access, req }, permissions))) continue;
    toolRegistry?.set(name, definition);
    added.push(definition);
  }
  return {
    toolDefinitions: [...toolDefinitions, ...added],
    toolNames: added.map(({ name }) => name),
  };
}

export interface ScheduleToolLoaderDeps {
  /** Called when a tool is about to run, so that a chat without one loads no schedule service. */
  getDeps: () => ScheduleToolDeps;
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** Whether a capability is in the request's enabled agent capabilities. */
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
}

/** One tool that a run is about to load. */
export interface ScheduleToolRequest {
  tool: string;
  req?: ServerRequest;
  /** The executing agent. */
  agent?: Pick<Partial<Agent>, 'id' | 'tool_options'> | null;
  toolRegistry?: LCToolRegistry;
}

export type ScheduleToolFactory = () => Promise<StructuredToolInterface | null>;

/**
 * The tool loader's dispatch for schedule tools. It answers null for a name whose definition in
 * the run's registry is not ours. Everything that decided about offering the tool is checked
 * again when it is about to run, because settings and roles can change during a run.
 */
export function createScheduleToolResolver({
  getRoleByName,
  checkCapability,
  getDeps,
}: ScheduleToolLoaderDeps): (params: ScheduleToolRequest) => ScheduleToolFactory | null {
  return ({ tool: name, req, agent, toolRegistry }) => {
    const spec = SPECS.get(name);
    if (!spec || !isScheduleTool(toolRegistry?.get(name))) return null;
    return async () => {
      const { user, config } = req ?? {};
      const agentId = agent?.id;
      if (!req || !user?.id || !agentId || !mayOffer(name, config, req)) return null;
      const [isEnabled, isPermitted, canWrite] = await Promise.all([
        checkCapability(req, AgentCapabilities.schedule),
        /** Without the request, so that no earlier answer is reused. */
        isAllowed({ user, getRoleByName }, spec.permissions),
        name === LIST_SCHEDULES ? isAllowed({ req, user, getRoleByName }, WRITE) : true,
      ]);
      if (!isEnabled || !isPermitted) return null;
      const userId = user.id;
      const limits = resolveScheduleToolLimits(
        agentsConfig(config)?.schedule,
        agent.tool_options?.[AgentCapabilities.schedule]?.limits,
      );
      const noCreate = isScheduleTool(toolRegistry?.get(CREATE_SCHEDULE))
        ? undefined
        : explain(config, req, canWrite);
      return spec.create(getDeps(), (runtime, input) => {
        const { key, origin, signal } = readRuntime(runtime, { userId, agentId, name, input });
        const { conversationId } = origin;
        return { req, userId, agentId, limits, key, conversationId, signal, noCreate };
      });
    };
  };
}

/** Why `create_schedule` is not among this run's tools. */
function explain(
  config: AppConfig | undefined,
  req: ServerRequest,
  canWrite: boolean,
): Refused['error'] {
  if (!canWrite) {
    return refuse('not_permitted', "The person's role may not create schedules.").error;
  }
  return (
    findObstacle(config, req) ??
    refuse(
      'nobody_to_ask',
      'Creating a schedule asks the person first, which this kind of chat cannot do. They can create it in Automations, or an administrator can allow it.',
    ).error
  );
}
