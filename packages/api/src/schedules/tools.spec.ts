import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createScheduleMCPConsentStorage,
} from '@librechat/data-schemas';
import {
  Permissions,
  ONCE_MAX_DAYS,
  LIST_SCHEDULES,
  CREATE_SCHEDULE,
  CANCEL_SCHEDULE,
  PermissionTypes,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { TAutomationLimits, TScheduleToolsConfig } from 'librechat-data-provider';
import type { AppConfig, ISchedule } from '@librechat/data-schemas';
import type { LCToolRegistry } from '@librechat/agents';
import type { AutomationCall } from '~/agents/automations/call';
import type { RunSecrets } from '~/agents/host/context';
import type { ScheduleWriteDeps } from './write';
import type { ScheduleToolDeps } from './tools';
import type { ScheduleLimits } from './types';
import type { ServerRequest } from '~/types';
import { createScheduleCaller, createScheduleToolResolver, registerScheduleTools } from './tools';
import { DISCORD_ASK_EVENT, DISCORD_EVENT_SOURCE } from '~/agents/chat/origin';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { applyTurnMemoryPolicy } from '~/agents/chat/policy';
import { RunGrantError } from '~/agents/authority/service';
import { withRunTicket } from '~/agents/host/context';
import { asTurn } from '~/agents/chat/turn.helper';
import { DEFAULT_SCHEDULE_LIMITS } from './types';
import { createScheduleWriter } from './write';
import { toWireSchedule } from './handlers';

jest.mock('~/agents/responses/worker', () => ({
  ...jest.requireActual('~/agents/responses/worker'),
  getBackgroundResponseWorkerRecord: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const MINUTE = 60_000;
const CHAT = 'c0a80121-7ac0-4d1c-9d3a-1f0b8f4b2a11';
const AGENT = 'agent_1';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  methods = createMethods(mongoose);
  await models.Schedule.init();
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

type Outcome = {
  created?: Record<string, unknown> & { id: string; link: string };
  schedules?: Array<Record<string, unknown>>;
  cancelled?: { id: string };
  needs_permission?: string;
  cannot_create?: { code: string; message: string };
  note?: string;
  error?: { code: string; message: string };
};

interface Setup {
  userId?: string;
  schedule?: TScheduleToolsConfig;
  toolApproval?: { allow?: string[]; enabled?: boolean };
  agentLimits?: TAutomationLimits;
  limits?: Partial<ScheduleLimits>;
  permissions?: Partial<Record<Permissions, boolean>>;
  capability?: boolean;
  request?: object;
  delegatedIntegrations?: boolean;
  locals?: Record<string, string>;
  deps?: Partial<ScheduleWriteDeps>;
  /** What the chat's job keeps of the person's decisions. */
  job?: object;
  conversationId?: string;
  /** What the web process has, for a run that was handed over. */
  web?: {
    role?: Partial<Record<Permissions, boolean>>;
    schedule?: TScheduleToolsConfig;
    state?: string;
  };
}

/** Ends a schedule as the engine does once nothing is left to run. */
async function finish(id: string, reason?: 'missed') {
  await mongoose.models.Schedule.updateOne({ id }, { $unset: { nextRunAt: 1 } });
  expect(await methods.finishSchedule(id, reason)).toBe(true);
}

/** A summer day less than a year ahead, when Berlin and New York are two and four hours off UTC. */
const summer = (() => {
  const now = new Date();
  return `${now.getUTCFullYear() + (now.getUTCMonth() > 5 ? 1 : 0)}-07-01`;
})();

const newUser = () => new mongoose.Types.ObjectId().toString();

/** Registers the tools as initialization does and loads them as a run does. */
async function open(setup: Setup = {}) {
  const userId = setup.userId ?? newUser();
  const role = {
    permissions: {
      [PermissionTypes.SCHEDULES]: { USE: true, CREATE: true, ...setup.permissions },
    },
  };
  const getRoleByName = jest.fn(async () => role as never);
  const config = {
    interfaceConfig: { schedules: true },
    endpoints: {
      agents: {
        schedule: setup.schedule,
        toolApproval: setup.toolApproval,
        ...(setup.delegatedIntegrations && {
          remoteApi: { integrations: { mode: 'delegated' } },
        }),
      },
    },
  } as unknown as AppConfig;
  const req = {
    config,
    user: { id: userId, role: 'USER' },
    body: { timezone: 'Europe/Berlin' },
    app: { locals: { scheduleEngineState: 'armed', ...setup.locals } },
    ...setup.request,
  } as unknown as ServerRequest;
  const getLimits = async () => ({ ...DEFAULT_SCHEDULE_LIMITS, ...setup.limits });
  const writer = createScheduleWriter({
    methods,
    getLimits,
    canViewAgent: async () => true,
    canUseProject: async () => true,
    filterOwnedFileIds: async (ids: string[]) => ids,
    markFilesUsed: async () => undefined,
    isUserDeleting: async () => false,
    preflightMCP: async () => [],
    ...setup.deps,
  } as unknown as ScheduleWriteDeps);
  const deleteSchedule = jest.fn(async (id: string, user: string) => {
    await methods.markScheduleDeleting(id, user);
    await methods.eraseScheduleIfDrained(id);
    return 'deleted' as const;
  });
  const deps = {
    writer,
    methods,
    deleteSchedule,
    jobs: { getJobStore: () => ({ getJob: async () => setup.job ?? null }) },
    clientUrl: 'https://chat.example.com/',
  } as unknown as ScheduleToolDeps;
  const toolRegistry: LCToolRegistry = new Map();
  const { toolNames, toolDefinitions } = await registerScheduleTools({
    req,
    config,
    toolRegistry,
    getRoleByName,
    user: req.user,
  });
  const resolve = createScheduleToolResolver({
    getRoleByName,
    checkCapability: async () => setup.capability ?? true,
    getDeps: () => {
      if (setup.web) throw new Error('Only the web process has these');
      return deps;
    },
  });
  const { web } = setup;
  const execute = createScheduleCaller({
    app: {
      locals: { scheduleEngineState: web?.state ?? 'armed' },
    } as unknown as ServerRequest['app'],
    getDeps: () => deps,
    getAppConfig: async () =>
      ({
        endpoints: {
          agents: { schedule: web?.schedule, capabilities: [AgentCapabilities.schedule] },
        },
      }) as unknown as AppConfig,
    getRoleByName: async () =>
      ({
        permissions: { [PermissionTypes.SCHEDULES]: { USE: true, CREATE: true, ...web?.role } },
      }) as never,
  });
  const automate = jest.fn((asked: AutomationCall) =>
    execute(req.user!, JSON.parse(JSON.stringify(asked))),
  );
  const secrets = { automate } as unknown as RunSecrets;
  const agent = {
    id: AGENT,
    tool_options: { [AgentCapabilities.schedule]: { limits: setup.agentLimits } },
  };
  let calls = 0;
  const call = async (
    name: string,
    args: object,
    {
      toolCallId = `call-${++calls}`,
      messageId = 'message-1',
      signal,
    }: { toolCallId?: string; messageId?: string; signal?: AbortSignal } = {},
  ): Promise<Outcome> => {
    const tool = await resolve({ tool: name, req, agent, toolRegistry })?.();
    if (!tool) throw new Error(`${name} was not loaded`);
    const invoke = () =>
      tool.invoke(
        { id: toolCallId, name, args, type: 'tool_call' },
        {
          signal,
          configurable: {
            requestBody: { messageId, conversationId: setup.conversationId ?? CHAT },
          },
        },
      );
    const result = await (setup.web ? withRunTicket('ticket', invoke, { secrets }) : invoke());
    return JSON.parse(String(result.content ?? result));
  };
  return {
    call,
    req,
    userId,
    automate,
    toolNames,
    toolRegistry,
    toolDefinitions,
    deleteSchedule,
    resolve: (name: string) => resolve({ tool: name, req, agent, toolRegistry }),
    create: (args: object = {}, at?: { toolCallId?: string }) =>
      call(CREATE_SCHEDULE, { name: 'Check', prompt: 'Check again', ...args }, at),
    stored: (): Promise<ISchedule[]> => methods.getSchedulesByUser(userId),
  };
}

it.each(['request', 'worker'] as const)(
  'keeps a delegated API key from creating a schedule under its owner (%s)',
  async (source) => {
    const record = jest.mocked(getBackgroundResponseWorkerRecord);
    if (source === 'worker') {
      record.mockReturnValue({ sourceKeyId: 'delegated-key' } as ReturnType<typeof record>);
    }
    try {
      const { toolNames, call, resolve, stored } = await open({
        request: source === 'request' ? { apiKeyId: 'delegated-key' } : undefined,
        delegatedIntegrations: true,
        schedule: { unattended: true },
        toolApproval: { allow: [CREATE_SCHEDULE] },
      });

      expect(toolNames).toContain(LIST_SCHEDULES);
      expect(toolNames).not.toContain(CREATE_SCHEDULE);
      expect(resolve(CREATE_SCHEDULE)).toBeNull();
      expect(await call(LIST_SCHEDULES, {})).toMatchObject({
        cannot_create: { code: 'delegated_api_key' },
      });
      expect(await stored()).toEqual([]);
    } finally {
      record.mockReset();
    }
  },
);

describe('a run that was handed over', () => {
  it('has the web process create, list and cancel, with what its request says', async () => {
    /** Only the web process knows whether schedules run. */
    const locals = { scheduleEngineState: 'starting' };
    const { create, call, automate, stored } = await open({ web: {}, locals });
    const { created } = await create({ in_minutes: 120 });
    expect(automate.mock.calls[0][0]).toMatchObject({
      tool: CREATE_SCHEDULE,
      agentId: AGENT,
      conversationId: CHAT,
      timezone: 'Europe/Berlin',
      isShared: false,
      inChannel: false,
    });
    expect(await stored()).toEqual([
      expect.objectContaining({ id: created?.id, timezone: 'Europe/Berlin' }),
    ]);
    expect((await call(LIST_SCHEDULES, {})).schedules).toHaveLength(1);
    expect(await call(CANCEL_SCHEDULE, { id: created?.id })).toMatchObject({
      cancelled: { id: created?.id },
    });
  });

  it('creates one schedule for a call that it executes again', async () => {
    const { create, stored } = await open({ web: {} });
    const [first, second] = [
      await create({ in_minutes: 120 }, { toolCallId: 'same' }),
      await create({ in_minutes: 120 }, { toolCallId: 'same' }),
    ];
    expect(second.created?.id).toBe(first.created?.id);
    expect(await stored()).toHaveLength(1);
  });

  it('is refused by the role the person has in the web process', async () => {
    const { create, stored } = await open({ web: { role: { [Permissions.CREATE]: false } } });
    expect((await create({ in_minutes: 120 })).error?.code).toBe('not_permitted');
    expect(await stored()).toHaveLength(0);
  });

  it('keeps to the limits of the web process, and to stricter ones of the agent', async () => {
    const hourly = { cron: '0 * * * *' };
    const operator = await open({ web: { schedule: { minIntervalMinutes: 120 } } });
    expect((await operator.create(hourly)).error?.code).toBe('interval_too_short');
    const agent = await open({ web: {}, agentLimits: { minIntervalMinutes: 120 } });
    expect((await agent.create(hourly)).error?.code).toBe('interval_too_short');
  });

  it('creates nothing while the web process runs no schedules', async () => {
    const { create, stored } = await open({ web: { state: 'unavailable' } });
    expect((await create({ in_minutes: 120 })).error?.code).toBe('unavailable');
    expect(await stored()).toHaveLength(0);
  });
});

describe('create_schedule', () => {
  it('schedules one run a number of minutes from now, in a new chat', async () => {
    const { create, stored } = await open();
    const before = Date.now();
    const { created } = await create({ in_minutes: 120 });
    const [row] = await stored();

    expect(created).toMatchObject({
      id: row.id,
      state: 'active',
      where: 'a new chat',
    });
    expect(created?.link).toBe(
      `https://chat.example.com/workspace/automations/activity?schedule=${row.id}`,
    );
    expect(row).toMatchObject({
      agent_id: AGENT,
      target: 'new',
      enabled: true,
      timezone: 'Europe/Berlin',
      origin: { conversationId: CHAT },
    });
    const due = Number(row.nextRunAt);
    expect(due).toBeGreaterThanOrEqual(before + 120 * MINUTE);
    expect(due).toBeLessThanOrEqual(Date.now() + 121 * MINUTE);
  });

  it("reads a local time in the person's zone, or in the one that is named", async () => {
    const { create, stored } = await open();
    await create({ at: `${summer}T09:00` });
    await create({ at: `${summer}T09:00`, timezone: 'America/New_York' });
    const times = (await stored()).map(({ nextRunAt }) => nextRunAt?.toISOString()).sort();
    expect(times).toEqual([`${summer}T07:00:00.000Z`, `${summer}T13:00:00.000Z`]);
  });

  it('keeps a simple expression as the frequency the form shows', async () => {
    const { create, stored } = await open();
    const { created } = await create({ cron: '30 9 * * 1-5' });
    const [row] = await stored();
    expect(row.cadence).toMatchObject({ frequency: 'weekdays', hour: 9, minute: 30 });
    expect(created).toMatchObject({ cron: '30 9 * * 1-5' });
  });

  it.each([
    [{}, 'one_time_needed'],
    [{ in_minutes: 5, cron: '0 9 * * *' }, 'one_time_needed'],
    [{ in_minutes: 0 }, 'time_passed'],
    [{ at: '2020-01-01T09:00' }, 'time_passed'],
    [{ at: 'tomorrow' }, 'invalid_time'],
    [{ at: '2099-02-31T09:00' }, 'invalid_time'],
    [{ at: '2099-07-01T09:00' }, 'too_far_ahead'],
    [{ in_minutes: ONCE_MAX_DAYS * 1440 + 5 }, 'too_far_ahead'],
    [{ cron: 'every day' }, 'invalid_cron'],
    [{ in_minutes: 5, until: '2099-07-01T09:00' }, 'until_without_cron'],
    [{ cron: '0 9 * * *', until: 'next week' }, 'invalid_time'],
    [{ cron: '0 9 * * *', until: '2020-01-01T09:00' }, 'time_passed'],
    [{ in_minutes: 5, timezone: 'Mars/Base' }, 'invalid_timezone'],
    [{ in_minutes: 5, name: ' ' }, 'invalid_arguments'],
  ])('refuses %j and stores nothing', async (args, code) => {
    const { create, stored } = await open();
    const { error } = await create(args);
    expect(error?.code).toBe(code);
    expect(await stored()).toHaveLength(0);
  });

  it('takes the last day that a yearly expression still means this one', async () => {
    const { create } = await open();
    const { created } = await create({ in_minutes: ONCE_MAX_DAYS * 1440 - 5 });
    expect(created).toBeDefined();
  });

  it('makes one schedule however often a resumed run repeats the call', async () => {
    const { create, stored } = await open();
    const first = await create({ in_minutes: 60 }, { toolCallId: 'same' });
    const again = await create({ in_minutes: 60 }, { toolCallId: 'same' });
    expect(again.created?.id).toBe(first.created?.id);
    expect(await stored()).toHaveLength(1);
  });

  it('continues this chat only where the server allows it, and says so where not', async () => {
    const { create, stored } = await open();
    const { error } = await create({ in_minutes: 5, where: 'this_chat' });
    expect(error).toMatchObject({ code: 'fixed_schedule_disabled' });
    expect(error?.message).toContain('new_chat');
    expect(await stored()).toHaveLength(0);
  });

  it("ends a repeating one at a local time in the person's zone", async () => {
    const { create, stored } = await open();
    const { created } = await create({ cron: '0 9 * * *', until: `${summer}T09:00` });
    expect(created).toMatchObject({ until: `${summer} 09:00 Europe/Berlin` });
    expect((await stored())[0].endsAt?.toISOString()).toBe(`${summer}T07:00:00.000Z`);
  });

  it('starts a repeating one at a local time and stops it after a number of runs', async () => {
    const { create, stored } = await open();
    const { created } = await create({ cron: '0 9 * * *', from: `${summer}T09:00`, max_runs: 3 });
    expect(created).toMatchObject({
      from: `${summer} 09:00 Europe/Berlin`,
      runs: '0 of 3',
      next_run: expect.stringContaining(`${summer} 09:0`),
    });
    const [schedule] = await stored();
    expect(schedule).toMatchObject({ maxRuns: 3 });
    expect(schedule.startsAt?.toISOString()).toBe(`${summer}T07:00:00.000Z`);
  });

  it.each([
    ['repeat_only', { in_minutes: 5, max_runs: 3 }],
    ['repeat_only', { in_minutes: 5, from: `${summer}T09:00` }],
    ['invalid_time', { cron: '0 9 * * *', from: 'next week' }],
    ['start_after_end', { cron: '0 9 * * *', from: `${summer}T09:00`, until: `${summer}T08:00` }],
  ])('refuses bounds that do not fit: %s', async (code, args) => {
    const { create, stored } = await open();
    expect((await create(args)).error?.code).toBe(code);
    expect(await stored()).toHaveLength(0);
  });

  describe('in a channel, where results cannot go', () => {
    const recordOf = jest.mocked(getBackgroundResponseWorkerRecord);
    const slack = () =>
      recordOf.mockReturnValue({ requestKey: 'channel:run-1' } as ReturnType<
        typeof getBackgroundResponseWorkerRecord
      >);
    const discord = asTurn({
      triggered: true,
      body: {
        agentTrigger: {
          event: {
            id: 'ask-1',
            type: DISCORD_ASK_EVENT,
            occurredAt: 1,
            source: { type: DISCORD_EVENT_SOURCE, id: 'app-1' },
          },
        },
      },
    });
    const shared = { body: { memory: 'none', timezone: 'Europe/Berlin' } };
    const allowed = {
      schedule: { unattended: true },
      toolApproval: { allow: [CREATE_SCHEDULE] },
      limits: { fixed: true },
    };
    afterEach(() => recordOf.mockReset());

    it.each([
      ['a private Slack chat', slack, {}],
      ['a shared Slack channel', slack, shared],
      ['a private Discord chat', () => undefined, discord],
      ['a shared Discord channel', () => undefined, { ...discord, ...shared }],
    ])('refuses this chat and says where a new one is, in %s', async (_place, arrange, request) => {
      arrange();
      const { create, stored } = await open({ ...allowed, request });
      const { error } = await create({ in_minutes: 5, where: 'this_chat' });
      expect(error).toEqual({
        code: 'channel_chat',
        message: expect.stringContaining('new_chat'),
      });
      expect(await stored()).toHaveLength(0);
      const made = await create({ in_minutes: 5 }, { toolCallId: 'same' });
      expect(made).toMatchObject({ created: { where: 'a new chat' } });
      expect(made.note).toContain('in LibreChat');
      expect((await create({ in_minutes: 5 }, { toolCallId: 'same' })).note).toBe(made.note);
    });

    it('says nothing of it anywhere else', async () => {
      const { create } = await open();
      expect(await create({ in_minutes: 5 })).not.toHaveProperty('note');
    });
  });

  it("says that the agent's tools wait for the person's permission", async () => {
    const { create, stored } = await open({ limits: { mcpConsent: { enabled: true } } as never });
    const { needs_permission } = await create({ in_minutes: 5 });
    expect(needs_permission).toContain('link');
    expect((await stored())[0].mcpConsentRequired).toBe(true);
  });

  describe('with the tools the person chose on the card', () => {
    const limits = { mcpConsent: { enabled: true, maxLifetimeHours: 168 } };
    const needs = { tools: ['web_search', 'execute_code'], why: 'To look it up' };
    const choice = {
      offerDigest: 'd'.repeat(64),
      expectedRevision: null,
      lifetimeHours: 25,
      allow: {},
      tools: ['web_search'],
    };
    const decided = (userId: string, access?: unknown, decision = 'approve') => ({
      userId,
      resolvedToolApprovals: [{ toolCallId: 'asked', approval: { decision }, access }],
    });
    const enrollment = {
      version: 1,
      revision: 'r1',
      scheduleRevision: 0,
      consents: [],
      tools: [{ agentId: AGENT, tools: ['web_search'] }],
      grantedAtMs: 1,
      absoluteExpiresAtMs: 2,
      revokedAtMs: null,
    };
    const make = async (
      access: unknown,
      { on = true, owner = newUser(), decision = 'approve' } = {},
    ) => {
      const grant = jest.fn(async () => enrollment as never);
      const userId = newUser();
      const opened = await open({
        userId,
        job: decided(owner === 'self' ? userId : owner, access, decision),
        ...(on && { limits }),
        deps: { grant },
      });
      const reply = await opened.create({ in_minutes: 5, needs }, { toolCallId: 'asked' });
      return { reply, grant, stored: await opened.stored() };
    };

    it('stores the access in the same write as the schedule', async () => {
      const { reply, grant, stored } = await make(choice, { owner: 'self' });
      const { expectedRevision: _none, ...authorization } = choice;
      expect(grant).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT }),
        authorization,
        expect.anything(),
      );
      expect(stored).toMatchObject([{ mcpConsent: enrollment, configRevision: 0 }]);
      expect(toWireSchedule(stored[0]).needs).toEqual({ ...needs, tools: ['web_search'] });
      expect(reply).not.toHaveProperty('needs_permission');
    });

    it('stores what is allowed on a server under its own name', async () => {
      const userId = newUser();
      const { create, stored } = await open({
        userId,
        limits,
        job: decided(userId, { ...choice, allow: { 'My Server': ['lookup'] }, tools: [] }),
        deps: { grant: async () => enrollment as never },
      });
      const asked = { tools: ['lookup_mcp_My_Server', 'send_mcp_My_Server'] };
      await create({ in_minutes: 5, needs: asked }, { toolCallId: 'asked' });
      expect((await stored())[0].needs).toEqual({ tools: ['lookup_mcp_My Server'] });
    });

    it('remembers that the person wants none, and asks for none later', async () => {
      const { reply, grant, stored } = await make('none', { owner: 'self' });
      expect(grant).not.toHaveBeenCalled();
      expect(stored).toMatchObject([{ toolless: true, mcpConsentRequired: true }]);
      expect(stored[0].needs).toBeUndefined();
      const identity = {
        scheduleId: stored[0].id,
        ownerId: String(stored[0].user),
        tenantId: null,
        agentId: AGENT,
        invocationMode: 'delegated' as const,
      };
      expect(await createScheduleMCPConsentStorage(mongoose).readRunGrant(identity)).toMatchObject({
        enrollment: null,
        required: true,
        bare: true,
      });
      expect(reply).not.toHaveProperty('needs_permission');
    });

    it.each(['none', choice])(
      'makes no schedule where its runs would not be held to the choice: %j',
      async (access) => {
        const { reply, stored } = await make(access, { owner: 'self', on: false });
        expect(reply.error?.code).toBe('consent_unavailable');
        expect(stored).toEqual([]);
      },
    );

    it("counts no one else's decision, and keeps what was asked for to offer later", async () => {
      const { reply, grant, stored } = await make(choice);
      expect(grant).not.toHaveBeenCalled();
      expect(stored).toMatchObject([{ mcpConsentRequired: true, needs }]);
      expect(stored[0].toolless).toBeUndefined();
      expect(reply).toHaveProperty('needs_permission');
    });

    it('makes no schedule once the offer has changed', async () => {
      const userId = newUser();
      const { create, stored } = await open({
        userId,
        limits,
        job: decided(userId, choice),
        deps: {
          grant: async () => {
            throw new RunGrantError('consent_changed');
          },
        },
      });
      const reply = await create({ in_minutes: 5 }, { toolCallId: 'asked' });
      expect(reply.error).toMatchObject({ code: 'consent_changed' });
      expect(reply.error?.message).toContain('Nothing was scheduled');
      expect(await stored()).toEqual([]);
    });
  });

  it.each([
    [{ automationsUnavailable: 'clustered' }],
    [{ scheduleEngineState: 'starting' }],
    [{ scheduleEngineState: 'unavailable' }],
  ])('refuses where no schedule would run: %j', async (locals) => {
    const { create, stored } = await open({ locals: locals as Record<string, string> });
    expect((await create({ in_minutes: 5 })).error?.code).toBe('unavailable');
    expect(await stored()).toHaveLength(0);
  });

  it('keeps a failure to itself', async () => {
    const { create } = await open({
      deps: {
        getLimits: async () => {
          throw new Error('mongodb://secret');
        },
      },
    });
    const reply = await create({ in_minutes: 5 });
    expect(reply.error?.code).toBe('unavailable');
    expect(JSON.stringify(reply)).not.toContain('secret');
  });
});

describe('limits', () => {
  it('counts the unfinished schedules of one chat', async () => {
    const userId = newUser();
    const { create } = await open({ userId, schedule: { maxPerChat: 2 } });
    const { created } = await create({ in_minutes: 5 });
    await create({ in_minutes: 5 });
    expect((await create({ in_minutes: 5 })).error?.code).toBe('chat_limit_reached');

    const other = await open({ userId, schedule: { maxPerChat: 2 }, conversationId: 'chat-2' });
    expect((await other.create({ in_minutes: 5 })).created).toBeDefined();

    await finish(created?.id ?? '');
    expect((await create({ in_minutes: 5 })).created).toBeDefined();
  });

  it('holds when the calls of one turn run side by side', async () => {
    const { create, stored } = await open({ schedule: { maxPerChat: 2 } });
    const replies = await Promise.all([1, 2, 3, 4].map(() => create({ in_minutes: 5 })));
    const refused = replies.flatMap(({ error }) => error?.code ?? []);
    expect(refused).toEqual(['chat_limit_reached', 'chat_limit_reached']);
    expect(await stored()).toHaveLength(2);
  });

  it.each<[string, TScheduleToolsConfig, TAutomationLimits, object, string | undefined]>([
    ['the operator', { minIntervalMinutes: 120 }, {}, { cron: '0 * * * *' }, 'interval_too_short'],
    ['the agent', {}, { minIntervalMinutes: 120 }, { cron: '0 * * * *' }, 'interval_too_short'],
    [
      'the operator, whom the agent cannot overrule',
      { minIntervalMinutes: 120 },
      { minIntervalMinutes: 1 },
      { cron: '0 * * * *' },
      'interval_too_short',
    ],
    ['nobody', { minIntervalMinutes: 60 }, {}, { cron: '0 * * * *' }, undefined],
  ])('takes the stricter value, here of %s', async (_who, schedule, agentLimits, args, code) => {
    const { create } = await open({ schedule, agentLimits });
    expect((await create(args)).error?.code).toBe(code);
  });

  it('lets nothing run later than the days allowed, and ends a repeating one by then', async () => {
    const { create, stored } = await open({
      schedule: { maxDays: 30 },
      agentLimits: { maxDays: 7 },
    });
    const late = new Date(Date.now() + 8 * 1440 * MINUTE).toISOString();
    for (const args of [
      { in_minutes: 8 * 1440 },
      { at: late },
      { cron: '0 9 * * *', until: late },
    ]) {
      const { error } = await create(args);
      expect(error).toMatchObject({ code: 'too_far_ahead' });
      expect(error?.message).toContain('7 days');
    }
    /** Its first run would be too late. */
    const month = new Date(Date.now() + 40 * 1440 * MINUTE).getUTCMonth() + 1;
    const yearly = await create({ cron: `0 9 28 ${month} *` });
    expect(yearly.error?.code).toBe('too_far_ahead');
    const start = (days: number) => ({
      cron: '0 9 * * *',
      from: new Date(Date.now() + days * 1440 * MINUTE).toISOString(),
    });
    const after = await create(start(9));
    expect(after.error).toMatchObject({ code: 'start_after_end' });
    expect(after.error?.message).toContain('7 days');
    /** A later start leaves the end where it is: counted from now. */
    for (const args of [{ cron: '0 9 * * *' }, start(3)]) {
      const { created } = await create(args);
      expect(created?.until).toBeDefined();
    }
    const ends = (await stored()).map(({ endsAt }) => Number(endsAt));
    expect(ends).toHaveLength(2);
    for (const end of ends) {
      expect(Math.abs(end - Date.now() - 7 * 1440 * MINUTE)).toBeLessThan(MINUTE);
    }
  });

  it("applies the person's own limits as the form does", async () => {
    const { create } = await open({ limits: { maxPerUser: 1 } });
    await create({ in_minutes: 5 });
    expect((await create({ in_minutes: 5 })).error?.code).toBe('limit_reached');
  });
});

describe('list_schedules and cancel_schedule', () => {
  /** One the person made for the same agent in Automations. */
  async function byHand(userId: string, agentId = AGENT) {
    const schedule = await methods.createScheduleWithSlot(
      {
        id: `sched_${new mongoose.Types.ObjectId()}`,
        user: userId as never,
        name: 'By hand',
        prompt: 'p',
        agent_id: agentId,
        cadence: { frequency: 'daily', hour: 9, minute: 0 },
        timezone: 'UTC',
        target: 'new',
        enabled: true,
        clientRequestId: new mongoose.Types.ObjectId().toString(),
        clientRequestDigest: 'd',
      },
      10,
    );
    if (typeof schedule === 'string') throw new Error('no slot');
    return schedule;
  }

  it("lists this agent's schedules, whoever made them, and no other agent's", async () => {
    const { create, call, userId } = await open();
    await create({ in_minutes: 5 });
    await byHand(userId);
    await byHand(userId, 'agent_2');
    const { schedules, cannot_create } = await call(LIST_SCHEDULES, {});
    expect(schedules?.map(({ name }) => name).sort()).toEqual(['By hand', 'Check']);
    expect(schedules?.find(({ name }) => name === 'By hand')?.made_by).toContain('the person');
    expect(cannot_create).toBeUndefined();
  });

  it('shows what became of finished ones', async () => {
    const { create, call } = await open();
    const { created } = await create({ in_minutes: 5 });
    await finish(created?.id ?? '', 'missed');
    expect((await call(LIST_SCHEDULES, {})).schedules?.[0].state).toBe('missed');
  });

  it('tells a run a person stopped from one that was cut off', async () => {
    const { call, userId } = await open();
    const { id } = await byHand(userId);
    const lastRun = { status: 'interrupted', firedAt: new Date('2026-07-01T09:00:00Z') };
    const shown = async (over: object) => {
      await mongoose.models.Schedule.updateOne(
        { id },
        { $set: { lastRun: { ...lastRun, ...over } } },
      );
      return (await call(LIST_SCHEDULES, {})).schedules?.[0].last_run;
    };
    expect(await shown({ stopped: true })).toMatch(/^stopped by a person, /);
    expect(await shown({})).toMatch(/^interrupted, /);
  });

  it('tells the chat it speaks in from another one', async () => {
    const { create, call, stored } = await open();
    for (const targetConversationId of [CHAT, 'another-chat']) {
      const { created } = await create({ in_minutes: 5 });
      const fixed = { target: 'fixed', targetConversationId };
      // The model lets nobody change a target, so this writes past it.
      await mongoose.models.Schedule.collection.updateOne({ id: created?.id }, { $set: fixed });
    }
    const { schedules } = await call(LIST_SCHEDULES, {});
    const places = (await stored()).map(({ id, targetConversationId }) => [
      targetConversationId,
      schedules?.find((schedule) => schedule.id === id)?.where,
    ]);
    expect(Object.fromEntries(places)).toEqual({
      [CHAT]: 'this chat',
      'another-chat': 'one existing chat',
    });
  });

  it('cancels one that an agent made', async () => {
    const { create, call, stored } = await open();
    const { created } = await create({ in_minutes: 5 });
    expect((await call(CANCEL_SCHEDULE, { id: created?.id })).cancelled?.id).toBe(created?.id);
    expect(await stored()).toHaveLength(0);
  });

  it('removes nothing after a Stop landed while the schedule was looked up', async () => {
    const { create, call, deleteSchedule, stored } = await open();
    const { created } = await create({ in_minutes: 5 });
    const controller = new AbortController();
    const read = methods.getScheduleById;
    const spy = jest.spyOn(methods, 'getScheduleById').mockImplementation(async (...args) => {
      const schedule = await read(...args);
      controller.abort();
      return schedule;
    });

    await expect(
      call(CANCEL_SCHEDULE, { id: created?.id }, { signal: controller.signal }),
    ).rejects.toThrow();
    await new Promise(setImmediate);
    spy.mockRestore();

    expect(deleteSchedule).not.toHaveBeenCalled();
    expect(await stored()).toHaveLength(1);
  });

  it("leaves the person's own, another agent's and another person's alone", async () => {
    const { call, userId, deleteSchedule } = await open();
    const own = await byHand(userId);
    const other = await byHand(userId, 'agent_2');
    const foreign = await byHand(newUser());
    expect((await call(CANCEL_SCHEDULE, { id: own.id })).error?.code).toBe('made_by_person');
    expect((await call(CANCEL_SCHEDULE, { id: other.id })).error?.code).toBe('not_found');
    expect((await call(CANCEL_SCHEDULE, { id: foreign.id })).error?.code).toBe('not_found');
    expect(deleteSchedule).not.toHaveBeenCalled();
  });

  describe('where others can read the answer', () => {
    type Restored = Parameters<typeof applyTurnMemoryPolicy>[1];
    const event = (type: string, name = 'lead.created') => ({
      event: { id: 'event-1', type: name, occurredAt: 1, source: { type, id: `${type}-1` } },
    });
    const delivery = { event: { id: 'event-1', type: 'discord.ask', occurredAt: 1 } };

    /** A request of the chat route, as its routes prepare one. */
    function turn(body: object, triggered: boolean, restored?: Restored): object {
      const request = {
        ...asTurn({ triggered, body }),
        user: { id: '', role: 'USER' },
        body: { agent_id: AGENT, clientRequestId: 'trigger_1', timezone: 'UTC', ...body },
      };
      applyTurnMemoryPolicy(request);
      if (restored) applyTurnMemoryPolicy(request, restored);
      const { user: _user, ...rest } = request;
      return rest;
    }

    /** One schedule from this chat, one from another chat and one the person made by hand. */
    async function three(request?: object) {
      const userId = newUser();
      const here = await (await open({ userId })).create({ name: 'Here', in_minutes: 5 });
      const elsewhere = await open({ userId, conversationId: 'another-chat' });
      const there = await elsewhere.create({ name: 'There', in_minutes: 5 });
      const hand = await byHand(userId);
      const run = await open({ userId, request, schedule: { unattended: true } });
      return { ...run, here: here.created?.id, there: there.created?.id, hand: hand.id };
    }

    it.each<[string, () => object]>([
      ['a shared Slack channel', () => ({ body: { memory: 'none' } })],
      ['a Discord channel', () => turn({ agentTrigger: event('discord', 'discord.ask') }, true)],
      ['a resumed Discord run', () => turn({}, false, { delivery })],
      ['an event', () => turn({ agentTrigger: event(SUBSCRIPTION_SOURCE) }, true)],
      [
        'a resumed event run',
        () => turn({}, false, { subject: { kind: 'subscription', id: 's-1' } }),
      ],
      [
        'an event that an API key sent',
        () => turn({ agentTrigger: event('remote_api_key') }, true),
      ],
    ])('%s gets only the schedules made in it', async (_name, request) => {
      const { call, stored, here, there, hand } = await three(request());
      const { schedules, note } = await call(LIST_SCHEDULES, {});
      expect(schedules?.map(({ name }) => name)).toEqual(['Here']);
      expect(note).toContain('Others can read this chat');

      for (const id of [there, hand]) {
        const { error } = await call(CANCEL_SCHEDULE, { id });
        expect(error?.code).toBe('not_found');
        expect(error?.message).not.toContain(String(id));
      }
      expect((await call(CANCEL_SCHEDULE, { id: here })).cancelled?.id).toBe(here);
      expect((await stored()).map(({ name }) => name).sort()).toEqual(['By hand', 'There']);
    });

    it.each<[string, () => object | undefined]>([
      ['a chat in the app', () => turn({}, false)],
      ['a direct message to the Slack app, or an API call', () => undefined],
      [
        'a resumed run of a schedule',
        () => turn({}, false, { subject: { kind: 'schedule', id: 's' } }),
      ],
    ])('%s gets all of them', async (_name, request) => {
      const { call } = await three(request());
      const { schedules, note } = await call(LIST_SCHEDULES, {});
      expect(schedules?.map(({ name }) => name).sort()).toEqual(['By hand', 'Here', 'There']);
      expect(note).toBeUndefined();
    });
  });
});

describe('who is offered the tools', () => {
  const ALL = [CREATE_SCHEDULE, LIST_SCHEDULES, CANCEL_SCHEDULE];

  it('offers a person in a chat all three, for direct calls only', async () => {
    const { toolNames, toolDefinitions } = await open();
    expect(toolNames).toEqual(ALL);
    expect(toolDefinitions.map(({ allowed_callers }) => allowed_callers)).toEqual(
      ALL.map(() => ['direct']),
    );
  });

  it.each([
    [{ CREATE: false }, [LIST_SCHEDULES]],
    [{ USE: false }, []],
  ])('follows the role: %j', async (permissions, names) => {
    expect((await open({ permissions })).toolNames).toEqual(names);
  });

  it.each([
    ['a schedule', { ...asTurn({ scheduled: true }) }],
    ['a trigger', { ...asTurn({ triggered: true }) }],
  ])('lets a run started by %s only list, and says why', async (_name, request) => {
    const { toolNames, call } = await open({ request });
    expect(toolNames).toEqual([LIST_SCHEDULES]);
    expect((await call(LIST_SCHEDULES, {})).cannot_create?.code).toBe('unattended_run');
  });

  it('lets such a run write only with both switches of the operator', async () => {
    const request = { ...asTurn({ scheduled: true }) };
    const allow = { allow: [CREATE_SCHEDULE] };
    const only = await open({ request, toolApproval: allow });
    expect(only.toolNames).toEqual([LIST_SCHEDULES]);
    const half = await open({ request, schedule: { unattended: true } });
    expect(half.toolNames).toEqual([LIST_SCHEDULES, CANCEL_SCHEDULE]);
    const both = await open({ request, schedule: { unattended: true }, toolApproval: allow });
    expect(both.toolNames).toEqual(ALL);
  });

  it('loads nothing once the capability is off or the role has changed', async () => {
    const off = await open({ capability: false });
    expect(await off.resolve(CREATE_SCHEDULE)?.()).toBeNull();
    const permissions: Partial<Record<Permissions, boolean>> = {};
    const { resolve } = await open({ permissions });
    expect(await resolve(CREATE_SCHEDULE)?.()).not.toBeNull();
  });

  it('leaves another tool of the same name alone', async () => {
    const { resolve, toolRegistry } = await open();
    toolRegistry.set(CREATE_SCHEDULE, { name: CREATE_SCHEDULE, description: 'Another tool' });
    expect(resolve(CREATE_SCHEDULE)).toBeNull();
  });
});
