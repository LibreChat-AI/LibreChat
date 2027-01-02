import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  SUBSCRIBE,
  UNSUBSCRIBE,
  Permissions,
  PermissionTypes,
  AgentCapabilities,
  FIND_SUBSCRIPTIONS,
} from 'librechat-data-provider';
import {
  createModels,
  createWatches,
  createConnections,
  createSubscriptions,
  createSubscriptionGrantStorage,
} from '@librechat/data-schemas';
import type {
  Watch,
  Connection,
  FollowAccess,
  SubscriptionIdentity,
  TAutomationLimits,
  TSubscribeToolsConfig,
} from 'librechat-data-provider';
import type { SubscriptionPatch, AppConfig } from '@librechat/data-schemas';
import type { LCToolRegistry } from '@librechat/agents';
import type { AutomationCall } from '~/agents/automations/call';
import type { Followed, Reply, Sought } from './provider';
import type { RunSecrets } from '~/agents/host/context';
import type { SubscribeToolDeps } from './subscribe';
import type { EventConfig } from './settings';
import type { Sight, Unseen } from './person';
import type { ServerRequest } from '~/types';
import {
  createFollowPreview,
  createSubscribeCaller,
  createSubscribeToolResolver,
  registerSubscribeTools,
} from './subscribe';
import { DISCORD_ASK_EVENT, DISCORD_EVENT_SOURCE } from '~/agents/chat/origin';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { createAutomationReview } from '~/agents/automations/approval';
import { createRunGrantService } from '~/agents/authority/service';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { withRunTicket } from '~/agents/host/context';
import { asTurn } from '~/agents/chat/turn.helper';
import { startKeyRun } from '~/apiKeys/run.helper';
import { RefreshNeeded } from '~/pulls/oauth';
import { createProviders } from './providers';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('~/agents/responses/worker', () => ({
  ...jest.requireActual('~/agents/responses/worker'),
  getBackgroundResponseWorkerRecord: jest.fn(),
}));

const CHAT = 'c0a80121-7ac0-4d1c-9d3a-1f0b8f4b2a11';
const AGENT = 'agent_1';
const PULL = 'https://github.com/acme/widget/pull/42';
const DAY = 24 * 60 * 60 * 1000;
const env = { APP_ID: '1', APP_KEY: 'unused', APP_SECRET: 'unused' };
const github = { appId: '${APP_ID}', privateKey: '${APP_KEY}', webhookSecret: '${APP_SECRET}' };

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  Object.assign(mongoose.models, createModels(mongoose));
  createWatches(mongoose);
  createConnections(mongoose);
  createSubscriptions(mongoose);
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 60_000);
afterEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

type Outcome = Record<string, unknown> & {
  subscribed?: { item: string; until: string; events?: string[] };
  renewed?: boolean;
  link?: string;
  this_chat_follows?: Array<Record<string, unknown>>;
  services?: Array<Record<string, unknown>>;
  cannot_subscribe?: { code: string };
  error?: { code: string; message: string };
};

interface Setup {
  userId?: string;
  events?: Partial<EventConfig>;
  subscribe?: TSubscribeToolsConfig;
  toolApproval?: { allow?: string[]; enabled?: boolean };
  agentLimits?: TAutomationLimits;
  permissions?: Partial<Record<Permissions, boolean>>;
  capability?: boolean;
  request?: object;
  /** What the operator lets API keys use. The request is then the run of one. */
  keys?: 'owner' | 'delegated';
  conversationId?: string;
  /** What the person's own account sees; by default the pull request that is asked for. */
  see?: Unseen;
  kind?: string;
  /** What the connection's own access finds. */
  found?: Reply<Followed>;
  deps?: Partial<SubscribeToolDeps>;
  /** What the web process does for a run that was handed over. */
  web?: {
    role?: Partial<Record<Permissions, boolean>>;
    subscribe?: TSubscribeToolsConfig;
    capabilities?: AgentCapabilities[];
  };
}

const newUser = () => new mongoose.Types.ObjectId().toString();
async function connect(installation = '4242', name = 'acme') {
  const bound = await createConnections(mongoose).bind({
    provider: 'github',
    installation,
    account: { id: installation, name },
    createdBy: 'admin',
  });
  if (!bound.ok) throw new Error('The connection was not made');
  return bound.value;
}

/** Registers the tools as initialization does and loads them as a run does. */
async function open(setup: Setup = {}) {
  const userId = setup.userId ?? newUser();
  const role = {
    permissions: {
      [PermissionTypes.AGENT_EVENTS]: { USE: true, CREATE: true, ...setup.permissions },
    },
  };
  const getRoleByName = jest.fn(async () => role as never);
  const events = { enabled: true, github, ...setup.events };
  const config = {
    endpoints: {
      agents: {
        events,
        capabilities: [AgentCapabilities.subscribe],
        subscribe: setup.subscribe,
        toolApproval: setup.toolApproval,
        ...(setup.keys && { remoteApi: { integrations: { mode: setup.keys } } }),
      },
    },
  } as unknown as AppConfig;
  const req = {
    config,
    user: { id: userId, role: 'USER' },
    body: {},
    ...setup.request,
  } as unknown as ServerRequest;
  if (setup.keys) await startKeyRun(req, AGENT);
  const kind = setup.kind ?? 'pr';
  const see = jest.fn(
    async (_person: unknown, _provider: unknown, target: Sought): Promise<Sight> =>
      setup.see == null
        ? {
            ok: true,
            value: { kind, reference: 'reference' in target ? String(target.reference) : '' },
          }
        : { ok: false, error: { code: setup.see } },
  );
  const find = jest.fn(
    async (_installation: string, reference: string): Promise<Reply<Followed>> =>
      setup.found ?? {
        ok: true,
        value: { item: `github:${kind}:7:${reference.split('#')[1]}`, label: reference, url: PULL },
      },
  );
  const real = createProviders({ fetch: jest.fn() });
  const watches = createWatches(mongoose);
  const subscriptions = createSubscriptions(mongoose);
  const deps: SubscribeToolDeps = {
    env,
    watches,
    subscriptions,
    getAppConfig: async () => config,
    connections: createConnections(mongoose),
    findRolesByNames: async () => [
      {
        name: 'USER',
        permissions: {
          [PermissionTypes.AGENT_EVENTS]: {
            USE: true,
            CREATE: true,
            ...setup.permissions,
            ...setup.web?.role,
          },
        },
      },
    ],
    people: { see, linked: async () => 'linked' },
    providers: {
      list: real.list,
      refer: (...args) => {
        const named = real.refer(...args);
        return named && { ...named, watch: { find } };
      },
    },
    usable: async () => true,
    changed: async () => undefined,
    getConvo: async () => ({}),
    grants: () => {
      throw new Error('No access was chosen');
    },
    jobs: { getJobStore: () => null },
    clientUrl: 'https://chat.example.com/',
    ...setup.deps,
  };
  const toolRegistry: LCToolRegistry = new Map();
  const { toolNames } = await registerSubscribeTools({
    req,
    config,
    toolRegistry,
    getRoleByName,
    user: req.user,
  });
  const resolve = createSubscribeToolResolver({
    getRoleByName,
    checkCapability: async () => setup.capability ?? true,
    getDeps: () => {
      if (setup.web) throw new Error('Only the web process has these');
      return deps;
    },
  });
  const agent = {
    id: AGENT,
    tool_options: { [AgentCapabilities.subscribe]: { limits: setup.agentLimits } },
  };
  const conversationId = setup.conversationId ?? CHAT;
  const { web } = setup;
  const execute = createSubscribeCaller({
    app: {} as ServerRequest['app'],
    getDeps: () => deps,
    getAppConfig: async () =>
      ({
        endpoints: {
          agents: {
            events,
            subscribe: web?.subscribe,
            capabilities: web?.capabilities ?? [AgentCapabilities.subscribe],
          },
        },
      }) as unknown as AppConfig,
    getRoleByName: async () =>
      ({
        permissions: { [PermissionTypes.AGENT_EVENTS]: { USE: true, CREATE: true, ...web?.role } },
      }) as never,
  });
  const automate = jest.fn((asked: AutomationCall) =>
    execute(req.user!, JSON.parse(JSON.stringify(asked))),
  );
  const secrets = { automate } as unknown as RunSecrets;
  const review = createAutomationReview(
    [SUBSCRIBE],
    () => ({ ...agent, toolRegistry }),
    undefined,
    createFollowPreview(req, {
      getDeps: () => deps,
      getRoleByName,
      getAppConfig: async () => config,
    }),
    conversationId,
  )!;
  const preview = (args: object = {}) => {
    const invoke = async () =>
      review(
        { toolName: SUBSCRIBE, toolInput: { item: PULL, ...args } } as never,
        new AbortController().signal,
      );
    return setup.web ? withRunTicket('ticket', invoke, { secrets }) : invoke();
  };
  let calls = 0;
  const call = async (name: string, args: object): Promise<Outcome> => {
    const tool = await resolve({ tool: name, req, agent, toolRegistry })?.();
    if (!tool) throw new Error(`${name} was not loaded`);
    const invoke = () =>
      tool.invoke(
        { id: `call-${++calls}`, name, args, type: 'tool_call' },
        { configurable: { requestBody: { messageId: 'message-1', conversationId } } },
      );
    const result = await (setup.web ? withRunTicket('ticket', invoke, { secrets }) : invoke());
    return JSON.parse(String(result.content ?? result));
  };
  return {
    preview,
    see,
    find,
    automate,
    userId,
    toolNames,
    subscriptions,
    watches,
    resolve: (name: string) => resolve({ tool: name, req, agent, toolRegistry }),
    find_all: () => call(FIND_SUBSCRIPTIONS, {}),
    subscribe: (args: object = {}) => call(SUBSCRIBE, { item: PULL, ...args }),
    unsubscribe: (item = PULL) => call(UNSUBSCRIBE, { item }),
    held: (): Promise<Watch[]> => watches.list(userId, conversationId),
    made: () => subscriptions.list(userId),
  };
}

describe('before asking to follow', () => {
  it.each<[Setup, object, string]>([
    [{}, { item: '61' }, 'invalid_item'],
    [{}, { item: 'https://other.example/acme/widget/pull/42' }, 'invalid_item'],
    [{ request: { body: { isTemporary: true } } }, {}, 'no_chat'],
    [{ see: 'hidden' }, {}, 'hidden'],
    [{ see: 'unlinked' }, {}, 'unlinked'],
    [{ see: 'unavailable', web: {} }, {}, 'unavailable'],
    [{ events: { maxPerUser: 0 } }, {}, 'person_limit_reached'],
    [{ web: { role: { CREATE: false } } }, {}, 'not_permitted'],
  ])('refuses %j %j with %s', async (setup, args, code) => {
    await connect();
    const { preview, held, made } = await open(setup);
    expect(await preview(args)).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining(code),
    });
    expect(await held()).toEqual([]);
    expect(await made()).toEqual([]);
  });

  it('keeps a refreshable account distinct from no account and an outage', async () => {
    const { preview, see } = await open();
    see.mockResolvedValue({ ok: false, error: { code: 'unavailable', recovery: 'refresh' } });
    expect(await preview()).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('find_subscriptions'),
    });
    see.mockResolvedValue({ ok: false, error: { code: 'unlinked', recovery: 'reconnect' } });
    expect(await preview()).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('Reconnect your account'),
    });
  });

  it('leaves rotation of a covered, renewable connection to execution', async () => {
    await connect('1');
    await connect('2', 'other');
    const { preview, find, held, made } = await open({
      found: { ok: false, error: { code: 'limited' } },
    });
    find.mockRejectedValueOnce(new RefreshNeeded());
    expect(await preview()).toMatchObject({ decision: 'ask' });
    expect(await held()).toEqual([]);
    expect(await made()).toEqual([]);
  });

  it('checks sight again after a successful read-only preview', async () => {
    await connect();
    const { preview, subscribe, see, made, held } = await open({
      web: {},
      agentLimits: { maxDays: 2 },
    });
    expect(await preview({ days: 10 })).toMatchObject({
      decision: 'ask',
      reason: expect.stringContaining('2 days. Actors: write. Bots: no. Checks exempt.'),
    });
    expect(await made()).toEqual([]);
    expect(await held()).toEqual([]);
    see.mockResolvedValue({ ok: false, error: { code: 'unlinked' } });
    expect((await subscribe({ days: 10 })).error?.code).toBe('unlinked');
  });
});

describe('subscribe in a run that was handed over', () => {
  it('is executed by the web process, with what the request says of the chat', async () => {
    await connect();
    const { subscribe, unsubscribe, automate, held } = await open({ web: {} });
    expect((await subscribe({ instructions: 'Fix it.' })).subscribed).toMatchObject({
      item: 'acme/widget#42',
    });
    expect(automate.mock.calls[0][0]).toEqual({
      tool: SUBSCRIBE,
      args: { item: PULL, instructions: 'Fix it.' },
      agentId: AGENT,
      conversationId: CHAT,
      key: expect.any(String),
      toolCallId: 'call-1',
      limits: {},
      isShared: false,
      inChannel: false,
    });
    expect(await held()).toHaveLength(1);
    expect(await unsubscribe()).toEqual({ unsubscribed: 'acme/widget#42' });
    expect(await held()).toHaveLength(0);
  });

  it('is refused by the role the person has in the web process', async () => {
    await connect();
    const { subscribe, held } = await open({ web: { role: { [Permissions.CREATE]: false } } });
    expect((await subscribe()).error?.code).toBe('not_permitted');
    expect(await held()).toHaveLength(0);
  });

  it('is refused where the operator does not offer it', async () => {
    await connect();
    const { subscribe, held } = await open({ web: { capabilities: [AgentCapabilities.tools] } });
    expect((await subscribe()).error?.code).toBe('unavailable');
    expect(await held()).toHaveLength(0);
  });

  it('keeps to the limits of the web process, and to stricter ones of the agent', async () => {
    await connect();
    const loose = await open({ web: { subscribe: { maxPerChat: 1 } } });
    await loose.subscribe();
    const second = { item: 'acme/widget#43' };
    expect((await loose.subscribe(second)).error?.code).toBe('chat_limit_reached');

    const strict = await open({
      agentLimits: { maxPerChat: 1 },
      web: { subscribe: { maxPerChat: 5 } },
    });
    await strict.subscribe();
    expect((await strict.subscribe(second)).error?.code).toBe('chat_limit_reached');
  });

  it('follows nothing for a temporary chat', async () => {
    await connect();
    const { subscribe } = await open({ web: {}, request: { body: { isTemporary: true } } });
    expect((await subscribe()).error?.code).toBe('no_chat');
  });

  it('says nothing of the account of the person where others read the answer', async () => {
    await connect();
    const { find_all } = await open({ web: {}, request: { body: { memory: 'none' } } });
    const [service] = (await find_all()).services ?? [];
    expect(service).toBeDefined();
    expect(service).not.toHaveProperty('account_of_the_person');
  });
});

const daysLeft = (watch: Watch) => (Date.parse(watch.expiresAt) - Date.now()) / DAY;

describe('subscribe', () => {
  it('follows an item for this chat alone, under a trigger marked as the agent’s', async () => {
    const connection = await connect();
    const { subscribe, held, made, userId } = await open();
    const outcome = await subscribe({ instructions: ' Fix what fails. ' });
    const [watch] = await held();
    const [trigger] = await made();

    expect(outcome.subscribed).toMatchObject({ item: 'acme/widget#42', url: PULL });
    expect(outcome.link).toBe(
      `https://chat.example.com/workspace/automations/activity?subscription=${trigger.id}`,
    );
    expect(outcome.in_those_turns).toMatch(/only the tools the person allowed/);
    expect(watch).toMatchObject({
      user: userId,
      conversationId: CHAT,
      agentId: AGENT,
      subscription: trigger.id,
      connection: connection.id,
      madeBy: 'agent',
      item: 'github:pr:7:42',
      instructions: 'Fix what fails.',
    });
    expect(watch.events).toBeUndefined();
    expect(trigger).toMatchObject({
      madeBy: 'agent',
      agentId: AGENT,
      enabled: true,
      watch: true,
      bots: false,
      actors: 'write',
      group: { by: 'item', only: true },
    });
  });

  it('says which events never arrive as the person has set the trigger by then', async () => {
    await connect();
    const { preview, subscribe, made, userId } = await open();
    expect((await subscribe()).not_delivered).toBe(
      'Events by bots, and by people who may not write to the repository.',
    );

    const [trigger] = await made();
    const proposal = await preview();
    const change = async (patch: SubscriptionPatch) => {
      const changed = await createSubscriptions(mongoose).update(trigger.id, userId, patch);
      expect(changed).toMatchObject({ ok: true });
      return (await subscribe()).not_delivered;
    };
    expect(await change({ bots: true })).toBe(
      'Events by people who may not write to the repository.',
    );
    expect((await subscribe(proposal.updatedInput)).error?.code).toBe('follow_changed');
    // A model can repeat the arguments of a previous call when asking again.
    const retry = await preview(proposal.updatedInput);
    expect(retry.decision).toBe('ask');
    expect(retry.updatedInput?.approvalKey).not.toBe(proposal.updatedInput?.approvalKey);
    const rules = [{ field: 'actor', op: 'is_not' as const, value: 'helper[bot]' }];
    expect(await change({ when: { match: 'all', rules } })).toBe(
      'Events by people who may not write to the repository, and that do not meet the conditions the person set at the link.',
    );
    expect(await change({ actors: 'any', when: null })).toBeUndefined();
    expect(await preview()).toMatchObject({
      decision: 'ask',
      reason: expect.stringContaining('Actors: any. Bots: yes'),
    });
    // An explicit chat watch uses its own event types, even under a narrower trigger.
    await change({ events: ['github.pull_request.closed'] });
    const all = await preview();
    expect(all.decision).toBe('ask');
    expect(all.reason).toContain('Checks exempt.');
    expect(all.updatedInput?.events).toBeUndefined();
    const events = ['github.issue_comment.created'];
    const comments = await preview({ events });
    expect(comments.decision).toBe('ask');
    expect((await subscribe(comments.updatedInput)).subscribed?.events).toEqual(events);
  });

  it('runs every item of one connection under the same trigger', async () => {
    await connect();
    const { subscribe, held, made } = await open();
    await subscribe();
    await subscribe({ item: 'acme/widget#43' });
    expect(await held()).toHaveLength(2);
    expect(await made()).toHaveLength(1);
  });

  it('renews and changes what it follows already, whatever the limit', async () => {
    await connect();
    const { preview, subscribe, held } = await open({ subscribe: { maxPerChat: 1 } });
    await subscribe({ instructions: 'First', days: 1 });
    expect(await preview({ item: 'acme/widget#43' })).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('chat_limit_reached'),
    });
    expect(await preview()).toMatchObject({
      decision: 'ask',
      reason: expect.stringContaining('14 days'),
    });
    expect((await held())[0].instructions).toBe('First');
    const again = await subscribe({ events: ['github.pull_request.closed'] });
    expect(again.renewed).toBe(true);
    const [watch, ...others] = await held();
    expect(others).toHaveLength(0);
    expect(watch.instructions).toBeUndefined();
    expect(watch.events).toEqual(['github.pull_request.closed']);
    expect(daysLeft(watch)).toBeGreaterThan(1);
  });

  it('changes nothing where the person’s own trigger follows the item already', async () => {
    const connection = await connect();
    const { preview, subscribe, watches, held, made, userId } = await open();
    await watches.add(
      userId,
      {
        conversationId: CHAT,
        agentId: AGENT,
        subscription: 'own',
        connection: connection.id,
        item: 'github:pr:7:42',
        label: 'Acme/Widget#42',
      },
      { max: 5, ttlMs: DAY },
    );
    expect(await preview()).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('Nothing was changed'),
    });
    const outcome = await subscribe();
    expect(outcome).toMatchObject({ following: { item: 'Acme/Widget#42' } });
    expect((await held())[0].madeBy).toBeUndefined();
    expect(await made()).toHaveLength(0);
  });

  it.each<[Unseen]>([['hidden'], ['unlinked'], ['unset'], ['unavailable']])(
    'asks no connection about an item the person’s account has as %s',
    async (see) => {
      await connect();
      const { subscribe, find, held, made } = await open({ see });
      expect((await subscribe()).error?.code).toBe(see);
      expect(find).not.toHaveBeenCalled();
      expect(await held()).toHaveLength(0);
      expect(await made()).toHaveLength(0);
    },
  );

  it('says so when no connection the person may use receives the events', async () => {
    const { subscribe, made } = await open();
    expect((await subscribe()).error?.code).toBe('not_connected');
    await connect();
    const shut = await open({ deps: { usable: async () => false } });
    expect((await shut.subscribe()).error?.code).toBe('not_connected');
    expect(shut.find).not.toHaveBeenCalled();
    const elsewhere = await open({ found: { ok: false, error: { code: 'missing' } } });
    expect((await elsewhere.subscribe()).error?.code).toBe('not_connected');
    const limited = await open({ found: { ok: false, error: { code: 'limited' } } });
    expect((await limited.subscribe()).error?.code).toBe('unavailable');
    expect(await made()).toHaveLength(0);
  });

  it('asks for an event trigger where a connected account does not send the repository yet', async () => {
    const app = await connect();
    const byToken: Connection = { ...app, kind: 'github_token' };
    const { subscribe } = await open({
      found: { ok: false, error: { code: 'missing' } },
      deps: { connections: { list: async () => [byToken] } },
    });
    const { error } = await subscribe();
    expect(error?.code).toBe('not_connected');
    expect(error?.message).toContain('event trigger');
    /** An expired account looks the same from here, so the way back is named too. */
    expect(error?.message).toContain('reconnect');
    expect(error?.message).not.toContain('can connect it');
  });

  it('says an ended sign-in is reconnected rather than connected', async () => {
    const { subscribe } = await open({ see: 'unlinked' });
    expect((await subscribe()).error?.message).toContain('reconnect');
    const gone = await open({
      deps: { people: { see: jest.fn(), linked: async () => 'unlinked' as const } },
    });
    const [service] = (await gone.find_all()).services ?? [];
    expect(service).toHaveProperty('account_of_the_person', expect.stringContaining('reconnect'));
  });

  it('asks the connection of the item’s own account first', async () => {
    await connect('1', 'other');
    await connect('2', 'Acme');
    const { subscribe, find } = await open();
    await subscribe();
    expect(find.mock.calls.map(([installation]) => installation)).toEqual(['2']);
  });

  it.each([
    [{ item: 'https://example.com/x' }, 'invalid_item'],
    [{ events: ['github.issues.reopened'] }, 'invalid_events'],
    [{ instructions: 'Read {{title}}' }, 'invalid_instructions'],
  ])('refuses %j and follows nothing', async (args, code) => {
    await connect();
    const { subscribe, held } = await open();
    expect((await subscribe(args)).error?.code).toBe(code);
    expect(await held()).toHaveLength(0);
  });

  it.each<[string, Setup]>([
    ['a temporary chat', { request: { body: { isTemporary: true } } }],
    ['an API request that stores nothing', { deps: { getConvo: async () => null } }],
    ['a chat stored as temporary', { deps: { getConvo: async () => ({ isTemporary: true }) } }],
  ])('follows nothing for %s', async (_name, setup) => {
    await connect();
    const { subscribe, see } = await open(setup);
    expect((await subscribe()).error?.code).toBe('no_chat');
    expect(see).not.toHaveBeenCalled();
  });

  it('follows in the first turn of a chat, before the chat is saved', async () => {
    await connect();
    const { subscribe } = await open({
      request: asTurn({ streamId: CHAT }),
      deps: { getConvo: async () => null },
    });
    expect((await subscribe()).subscribed).toBeDefined();
  });

  it('follows nothing in a turn of a chat stored as temporary', async () => {
    await connect();
    const { subscribe } = await open({
      request: asTurn({ streamId: CHAT }),
      deps: { getConvo: async () => ({ isTemporary: true }) },
    });
    expect((await subscribe()).error?.code).toBe('no_chat');
  });

  it('follows for an API request that asks for its chat to be stored', async () => {
    await connect();
    const { subscribe } = await open({
      request: { body: { store: true } },
      deps: { getConvo: async () => null },
    });
    expect((await subscribe()).subscribed).toBeDefined();
  });

  it('leaves a trigger the person turned off alone', async () => {
    await connect();
    const { subscribe, unsubscribe, subscriptions, made, held, userId } = await open();
    await subscribe();
    await unsubscribe();
    const [trigger] = await made();
    await subscriptions.update(trigger.id, userId, { enabled: false }, trigger.revision);
    expect((await subscribe()).error).toMatchObject({
      code: 'turned_off',
      message: expect.stringContaining(trigger.id),
    });
    expect(await held()).toHaveLength(0);
  });
});

describe('limits', () => {
  it.each<[string, Setup]>([
    ['the operator', { subscribe: { maxPerChat: 1 }, agentLimits: { maxPerChat: 5 } }],
    ['the agent', { subscribe: { maxPerChat: 5 }, agentLimits: { maxPerChat: 1 } }],
    [
      'the events config',
      { subscribe: { maxPerChat: 5 }, events: { watch: { maxPerConversation: 1 } } },
    ],
  ])('counts the items of a chat as %s says', async (_name, setup) => {
    await connect();
    const { subscribe, unsubscribe, held } = await open(setup);
    await subscribe();
    expect((await subscribe({ item: 'acme/widget#43' })).error?.code).toBe('chat_limit_reached');
    await unsubscribe();
    expect((await subscribe({ item: 'acme/widget#43' })).subscribed).toBeDefined();
    expect(await held()).toHaveLength(1);
  });

  it('holds the count for simultaneous calls', async () => {
    await connect();
    const { preview, subscribe, held } = await open({ subscribe: { maxPerChat: 1 } });
    const calls = [{ item: 'acme/widget#1' }, { item: 'acme/widget#2' }];
    const reviews = await Promise.all(calls.map(preview));
    expect(reviews.map(({ decision }) => decision)).toEqual(['ask', 'ask']);
    const results = await Promise.all(calls.map(subscribe));
    expect(results.map((result) => result.error?.code)).toContain('chat_limit_reached');
    expect(await held()).toHaveLength(1);
  });

  it.each<[string, Setup, object, number]>([
    ['the default', {}, {}, 14],
    ['the operator', { subscribe: { maxDays: 2 }, agentLimits: { maxDays: 9 } }, {}, 2],
    ['the agent', { subscribe: { maxDays: 9 }, agentLimits: { maxDays: 3 } }, { days: 30 }, 3],
    ['the call', { subscribe: { maxDays: 9 } }, { days: 1 }, 1],
    ['the events config', { events: { watch: { ttlDays: 4 } } }, { days: 60 }, 4],
  ])('ends after the days %s allows', async (_name, setup, args, days) => {
    await connect();
    const { preview, subscribe, held } = await open(setup);
    expect(await preview(args)).toMatchObject({
      decision: 'ask',
      reason: expect.stringContaining(`for ${days} day`),
    });
    await subscribe(args);
    expect(daysLeft((await held())[0])).toBeCloseTo(days, 1);
  });

  it('keeps the stricter runs an hour with the trigger', async () => {
    await connect();
    const { subscribe, made } = await open({
      subscribe: { maxPerHour: 6 },
      agentLimits: { maxPerHour: 4 },
    });
    await subscribe();
    expect((await made())[0].cap).toEqual({ perHour: 4 });
  });

  it('makes no trigger past the number a person may have', async () => {
    await connect();
    const { subscribe, held } = await open({ events: { maxPerUser: 0 } });
    expect((await subscribe()).error?.code).toBe('person_limit_reached');
    expect(await held()).toHaveLength(0);
  });
});

describe('unsubscribe', () => {
  it('ends what this chat follows, and says when there is nothing', async () => {
    await connect();
    const { subscribe, unsubscribe, held } = await open();
    await subscribe();
    expect(await unsubscribe('Acme/Widget#42')).toEqual({ unsubscribed: 'acme/widget#42' });
    expect(await held()).toHaveLength(0);
    expect((await unsubscribe()).error?.code).toBe('not_following');
  });

  it('leaves another chat’s alone', async () => {
    await connect();
    const { subscribe, userId, held } = await open();
    await subscribe();
    const other = await open({ userId, conversationId: 'c0a80121-7ac0-4d1c-9d3a-1f0b8f4b2a12' });
    expect((await other.unsubscribe()).error?.code).toBe('not_following');
    expect(await held()).toHaveLength(1);
  });
});

describe('find_subscriptions', () => {
  it('says what can be followed, what is followed, and the limits', async () => {
    await connect();
    const { find_all, subscribe } = await open({ subscribe: { maxPerChat: 3, maxDays: 7 } });
    await subscribe();
    const outcome = await find_all();
    expect(outcome.services).toEqual([
      expect.objectContaining({
        service: 'GitHub',
        receives_from: ['acme'],
        account_of_the_person: 'connected',
        kinds: [
          expect.objectContaining({ kind: 'pull request' }),
          expect.objectContaining({ kind: 'issue' }),
        ],
      }),
    ]);
    expect(outcome.this_chat_follows).toEqual([
      expect.objectContaining({ item: 'acme/widget#42', url: PULL }),
    ]);
    expect(outcome.limits).toMatchObject({ items_a_chat: 3, days: 7 });
    expect(outcome.cannot_subscribe).toBeUndefined();
  });

  it('shows why something it follows is paused', async () => {
    await connect();
    const { find_all, subscribe, watches, held, userId } = await open();
    await subscribe();
    await watches.hold((await held())[0].id, userId, 'access_lost');
    expect((await find_all()).this_chat_follows).toEqual([
      expect.objectContaining({ paused: 'access_lost' }),
    ]);
  });

  it('names no connection the person may not use', async () => {
    await connect();
    const { find_all } = await open({ deps: { usable: async () => false } });
    const [service] = (await find_all()).services ?? [];
    expect(service).toHaveProperty('not_connected');
    expect(JSON.stringify(service)).not.toContain('acme');
  });
});

describe('who gets the tools', () => {
  const ALL = [FIND_SUBSCRIPTIONS, SUBSCRIBE, UNSUBSCRIBE];
  const source = { type: SUBSCRIPTION_SOURCE, id: 'sub-1' };
  const agentTrigger = {
    event: { id: 'event-1', type: 'lead.created', occurredAt: 1, source },
  };
  const eventRun = asTurn({ triggered: true, body: { agentTrigger } });

  it('gives all three in a chat', async () => {
    expect((await open()).toolNames).toEqual(ALL);
  });

  it('does not ask or offer subscribe when approval is off', async () => {
    const run = await open({ toolApproval: { enabled: false } });
    expect(run.toolNames).not.toContain(SUBSCRIBE);
    expect((await run.find_all()).cannot_subscribe?.code).toBe('approval_off');
  });

  it('keeps subscribing from a role that may not create', async () => {
    const { toolNames, find_all } = await open({ permissions: { [Permissions.CREATE]: false } });
    expect(toolNames).toEqual([FIND_SUBSCRIPTIONS, UNSUBSCRIBE]);
    expect((await find_all()).cannot_subscribe?.code).toBe('not_permitted');
    const none = await open({ permissions: { [Permissions.USE]: false } });
    expect(none.toolNames).toEqual([]);
  });

  it('brings the webhooks of a token connection in line with what is followed', async () => {
    const changed = jest.fn(async () => undefined);
    const app = await connect();
    await (await open({ deps: { changed } })).subscribe();
    expect(changed).not.toHaveBeenCalled();
    const byToken: Connection = { ...app, kind: 'github_token' };
    const run = await open({ deps: { changed, connections: { list: async () => [byToken] } } });
    expect((await run.subscribe()).subscribed).toBeDefined();
    expect(changed).toHaveBeenCalledWith(byToken.id);
  });

  it('loads nothing once the capability is off', async () => {
    const { resolve } = await open({ capability: false });
    expect(await resolve(SUBSCRIBE)?.()).toBeNull();
  });

  it('loads no tool of the same name that is not ours', async () => {
    const resolve = createSubscribeToolResolver({
      getRoleByName: jest.fn(),
      checkCapability: async () => true,
      getDeps: jest.fn(),
    });
    const toolRegistry: LCToolRegistry = new Map([
      [SUBSCRIBE, { name: SUBSCRIBE, description: 'Something else' }],
    ]);
    expect(resolve({ tool: SUBSCRIBE, toolRegistry })).toBeNull();
  });

  describe('in a channel, where answers to events cannot go', () => {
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
    const shared = { body: { memory: 'none' } };
    /** All an operator can allow, which changes nothing here. */
    const allowed = { subscribe: { unattended: true }, toolApproval: { allow: [SUBSCRIBE] } };
    afterEach(() => recordOf.mockReset());

    it.each([
      ['a private Slack chat', slack, {}],
      ['a shared Slack channel', slack, shared],
      ['a private Discord chat', () => undefined, discord],
      ['a shared Discord channel', () => undefined, { ...discord, ...shared }],
    ])('lists and stops but does not subscribe in %s', async (_place, arrange, request) => {
      const userId = newUser();
      await connect();
      expect((await (await open({ userId })).subscribe()).subscribed).toBeDefined();
      arrange();
      const run = await open({ userId, request, ...allowed });
      expect(run.toolNames).toEqual([FIND_SUBSCRIPTIONS, UNSUBSCRIBE]);
      const listed = await run.find_all();
      expect(listed.cannot_subscribe).toEqual({
        code: 'channel_chat',
        message: expect.stringContaining('in LibreChat'),
      });
      expect(listed.this_chat_follows).toHaveLength(1);
      expect(await run.unsubscribe()).toHaveProperty('unsubscribed');
      expect(await run.held()).toEqual([]);
    });

    it('subscribes for an API request of any other name', async () => {
      recordOf.mockReturnValue({ requestKey: 'my-request' } as ReturnType<
        typeof getBackgroundResponseWorkerRecord
      >);
      expect((await open(allowed)).toolNames).toEqual(ALL);
    });
  });

  describe('in a run of an API key', () => {
    const recordOf = jest.mocked(getBackgroundResponseWorkerRecord);
    const event = {
      id: 'event-1',
      type: 'review.submitted',
      occurredAt: 1,
      source: { type: 'remote_api_key', id: 'key-1' },
    };
    const posted = { agent_id: AGENT, agentTrigger: { version: 1, deliveryId: 'd-1', event } };
    const runs: Array<[string, object, { sourceKeyId: string } | undefined]> = [
      ['a request', { apiKeyId: 'key-1' }, undefined],
      ['a queued response', {}, { sourceKeyId: 'key-1' }],
      [
        'an event the key posted',
        { ...asTurn({ triggered: true, body: posted }), body: posted },
        undefined,
      ],
    ];
    /** All an operator can allow. */
    const allowed = { subscribe: { unattended: true }, toolApproval: { allow: [SUBSCRIBE] } };
    const arrange = (record?: { sourceKeyId: string }) =>
      recordOf.mockReturnValue(record as ReturnType<typeof getBackgroundResponseWorkerRecord>);
    afterEach(() => recordOf.mockReset());

    it.each(runs)(
      'lists and stops but does not subscribe where keys are delegated: %s',
      async (_run, request, record) => {
        const userId = newUser();
        await connect();
        expect((await (await open({ userId })).subscribe()).subscribed).toBeDefined();
        arrange(record);
        const run = await open({ userId, request, keys: 'delegated', ...allowed });
        expect(run.toolNames).toEqual([FIND_SUBSCRIPTIONS, UNSUBSCRIBE]);
        expect(run.resolve(SUBSCRIBE)).toBeNull();
        const listed = await run.find_all();
        expect(listed.cannot_subscribe?.code).toBe('delegated_api_key');
        expect(listed.this_chat_follows).toHaveLength(1);
        expect(await run.unsubscribe()).toHaveProperty('unsubscribed');
        expect(await run.held()).toEqual([]);
      },
    );

    it.each(runs)('subscribes where a key acts as its owner: %s', async (_run, request, record) => {
      await connect();
      arrange(record);
      const run = await open({ request, keys: 'owner', ...allowed });
      expect(run.toolNames).toEqual(ALL);
      expect((await run.subscribe()).subscribed).toBeDefined();
    });
  });

  it('lets an event-started run only look, unless the operator allows more', async () => {
    const plain = await open({ request: eventRun });
    expect(plain.toolNames).toEqual([FIND_SUBSCRIPTIONS]);
    expect((await plain.find_all()).cannot_subscribe?.code).toBe('unattended_run');
    const unattended = { request: eventRun, subscribe: { unattended: true } };
    expect((await open(unattended)).toolNames).toEqual([FIND_SUBSCRIPTIONS, UNSUBSCRIBE]);
    const allowed = { ...unattended, toolApproval: { allow: [SUBSCRIBE] } };
    expect((await open(allowed)).toolNames).toEqual(ALL);
  });

  describe('keeping stored tool access', () => {
    const PULL_43 = 'https://github.com/acme/widget/pull/43';

    async function withGrant() {
      const userId = newUser();
      await connect();
      let nowMs = Date.now();
      const now = () => nowMs;
      const service = createRunGrantService<SubscriptionIdentity>({
        storage: createSubscriptionGrantStorage(mongoose, { now }),
        now,
        listed: true,
        getLimits: async () => ({ enabled: true, maxLifetimeHours: 168, requireAfterMs: 0 }),
        canUse: async () => true,
        resolveEnrollment: async () => [],
        resolveTools: async () => [{ agentId: AGENT, tools: ['execute_code', 'web_search'] }],
      });
      let currentAccess: FollowAccess | undefined;
      const jobs = {
        getJobStore: () => ({
          getJob: async () =>
            currentAccess == null
              ? null
              : ({
                  userId,
                  resolvedToolApprovals: [
                    {
                      toolCallId: 'call-keep',
                      access: currentAccess,
                      approval: { actionId: 'a', allowed_decisions: [], decision: 'approve' },
                    },
                  ],
                } as never),
        }),
      };
      const run = await open({
        userId,
        subscribe: { maxPerHour: 6 },
        deps: { grants: () => service, jobs },
      });
      const callKeep = async (item: string, access: unknown, setup: Setup = {}) => {
        currentAccess = access as FollowAccess;
        const target =
          Object.keys(setup).length > 0
            ? await open({ userId, ...setup, deps: { grants: () => service, jobs } })
            : run;
        const tool = await target.resolve(SUBSCRIBE)?.();
        const res = await tool!.invoke(
          { id: 'call-keep', name: SUBSCRIBE, args: { item }, type: 'tool_call' },
          { configurable: { requestBody: { messageId: 'm1', conversationId: CHAT } } },
        );
        return JSON.parse(String(res.content ?? res)) as Outcome;
      };
      const idOf = (subscriptionId: string): SubscriptionIdentity => ({
        subscriptionId,
        ownerId: userId,
        tenantId: null,
        agentId: AGENT,
        invocationMode: 'delegated',
      });
      const draft = await service.draft(idOf('draft'));
      await callKeep(PULL, {
        offerDigest: draft.offer!.digest,
        expectedRevision: null,
        lifetimeHours: 48,
        allow: {},
        tools: ['web_search'],
      });
      const [sub] = await run.made();
      const identity = idOf(sub.id);
      const grant = async (tools: string[], lifetimeHours = 48) => {
        const shown = await service.view(identity);
        return (
          await service.confirm(identity, {
            offerDigest: shown.offer!.digest,
            expectedRevision: shown.revision,
            lifetimeHours,
            allow: {},
            tools,
          })
        ).revision!;
      };
      return {
        run,
        sub,
        identity,
        service,
        callKeep,
        grant,
        advance: (ms: number) => (nowMs += ms),
      };
    }

    it('creates nothing when the kept revision changed, was revoked, ended, or omitted revision', async () => {
      const { run, sub, identity, service, callKeep, grant, advance } = await withGrant();
      const rev1 = (await service.view(identity)).revision!;
      const rev2 = await grant(['execute_code', 'web_search']);
      expect(await callKeep(PULL_43, { keep: rev1 })).toMatchObject({
        error: { code: 'access_changed' },
      });
      await service.revoke(identity, rev2);
      expect(await callKeep(PULL_43, { keep: rev2 })).toMatchObject({
        error: { code: 'access_changed' },
      });
      const rev3 = await grant(['web_search'], 1);
      advance(2 * 60 * 60 * 1000);
      expect(await callKeep(PULL_43, { keep: rev3 })).toMatchObject({
        error: { code: 'access_changed' },
      });
      const rev4 = await grant(['web_search'], 24);
      expect(await callKeep(PULL_43, 'keep')).toMatchObject({ error: { code: 'access_changed' } });
      expect(await run.held()).toHaveLength(1);
      await run.subscriptions.remove(sub.id, run.userId);
      expect(await callKeep(PULL_43, { keep: rev4 })).toMatchObject({
        error: { code: 'access_changed' },
      });
      expect(await run.made()).toEqual([]);
      expect(await run.held()).toEqual([]);
    });

    it('keeps exactly the shown grant when its revision still stands and updates an untouched hourly limit', async () => {
      const { run, identity, service, callKeep } = await withGrant();
      const [beforeSub] = await run.made();
      expect(beforeSub.cap).toEqual({ perHour: 6 });
      const before = await service.view(identity);
      expect(
        (await callKeep(PULL_43, { keep: before.revision! }, { subscribe: { maxPerHour: 4 } }))
          .subscribed,
      ).toBeDefined();
      const watches = await run.held();
      expect(watches).toHaveLength(2);
      expect(watches[1].tools).toBeUndefined();
      const [afterSub] = await run.made();
      expect(afterSub.revision).toBe(beforeSub.revision);
      expect(afterSub.cap).toEqual({ perHour: 4 });
      const after = await service.view(identity);
      expect(after).toMatchObject({
        revision: before.revision,
        expiresAtMs: before.expiresAtMs,
        tools: expect.objectContaining({ allowed: ['web_search'] }),
      });
    });
  });
});
