import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PermissionBits,
  resolveSubagents,
  agentsEndpointSchema,
  AgentCapabilities,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_GRAPH_NODES,
} from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { Agent, GraphEdge } from 'librechat-data-provider';
import type { Response } from 'express';
import type { DiscoverConnectedAgentsParams, GraphSubagentHostConfig } from '../discovery';
import type { RemoteSubagentsDeps, RemoteSubagentsParams } from './discovery';
import type { InitializedAgent } from '../initialize';
import type { MCPManager } from '~/mcp/MCPManager';
import type { LazySubagentAgent } from '../run';
import type { ServerRequest } from '~/types';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockInitializeAgent = jest.fn();
jest.mock('../initialize', () => ({
  initializeAgent: (...args: unknown[]) => mockInitializeAgent(...args),
}));

const mockValidateAgentModel = jest.fn();
jest.mock('../validation', () => ({
  validateAgentModel: (...args: unknown[]) => mockValidateAgentModel(...args),
}));

import { getResumeAgentSnapshot } from '../hitl/inspection';
import { discoverConnectedAgents } from '../discovery';
import { setUpSubagents } from '../subagents/run';
import { resolveRemoteSubagents } from './discovery';

const makeReq = (): ServerRequest =>
  ({ user: { id: 'u1', role: 'USER' } }) as unknown as ServerRequest;

const makeRes = (): Response => ({}) as unknown as Response;

const makeAgent = (id: string, edges: GraphEdge[] = []): Agent =>
  ({
    id,
    _id: `mongo-${id}`,
    provider: 'openai',
    model: 'gpt-4o',
    edges,
  }) as unknown as Agent;

const makeConfig = (id: string, edges: GraphEdge[] = []): InitializedAgent =>
  ({
    id,
    provider: 'openai',
    model: 'gpt-4o',
    edges,
    tools: [],
  }) as unknown as InitializedAgent;

interface Run extends DiscoverConnectedAgentsParams {
  rootConfigs: GraphSubagentHostConfig[];
  skippedAgentIds?: Set<string>;
}

/** What a case decides itself. Everything else is what an API run uses. */
interface Case {
  getAgent: RemoteSubagentsDeps<object>['getVersionedAgent'];
  checkPermission: (
    params: Parameters<RemoteSubagentsDeps<object>['getEffectivePermissions']>[0],
  ) => Promise<boolean>;
  prepareSelectedAgent?: (agent: { id: string }) => Promise<void>;
  /** Told of each agent whose machine is chosen. */
  place?: (agentId: string) => void;
  sdkRuntimes?: object;
}

async function setUp(
  { req, res, rootConfigs, primaryConfig, skippedAgentIds = new Set(), ...shared }: Run,
  { getAgent, checkPermission, prepareSelectedAgent, place, sdkRuntimes }: Case,
) {
  const agentToolContexts = new Map<string, object>(rootConfigs.map(({ id }) => [id, {}]));
  const capabilities = [AgentCapabilities.subagents, AgentCapabilities.subagent_graphs];
  /** As `initializeAgent` leaves them. */
  for (const root of rootConfigs) root.subagents = resolveSubagents(root.subagents, capabilities);
  const agents = { ...agentsEndpointSchema.parse({ sdkRuntimes }), capabilities };
  const params = {
    req: { ...req, config: { ...req.config, endpoints: { agents } } },
    res,
    primaryConfig,
    skippedAgentIds,
    agentToolContexts,
    hasHandoffs: true,
    agentConfigs: new Map(rootConfigs.slice(1).map((config) => [config.id, config])),
    connected: { signal: new AbortController().signal, ...shared, primaryConfig },
    access: {
      accessibleSkillIds: [],
      editableSkillIds: [],
      skillStates: {},
      memoryAvailable: false,
      codeEnvAvailable: false,
      statefulSessionsAvailable: false,
    },
    getEndpointModels: async () => ({}),
    getRunContext: () => ({
      readMemories: async () => ({ contents: [] }),
      mcpManager: {} as MCPManager,
    }),
  } as unknown as RemoteSubagentsParams<object>;
  const deps = {
    db: {},
    getAppConfig: jest.fn(),
    getVersionedAgent: getAgent,
    loadToolsForSignal: () => jest.fn(),
    buildAgentToolContext: () => ({}),
    getEffectivePermissions: async (query) =>
      query.resourceType === ResourceType.REMOTE_AGENT && (await checkPermission(query))
        ? PermissionBits.VIEW
        : 0,
  } as Pick<
    RemoteSubagentsDeps<object>,
    'getVersionedAgent' | 'getEffectivePermissions'
  > as RemoteSubagentsDeps<object>;
  const { userMCPAuthMap: auth } = await resolveRemoteSubagents(params, deps, {
    setUpSubagents: (run, host) => {
      const original = run.routing.place;
      jest.spyOn(run.routing, 'place').mockImplementation((input) => {
        place?.(input.agent.id);
        return original(input);
      });
      return setUpSubagents(run, host);
    },
    context: {
      buildAgentScopedContext: async () => new Map(),
      applyContextToAgent: async ({ agent }) => {
        await prepareSelectedAgent?.(agent as { id: string });
      },
    },
  });
  const roots = new Set(rootConfigs.map(({ id }) => id));
  /** The subagents that a tool call of the run would find. */
  const loaded = () => [...agentToolContexts.keys()].filter((id) => !roots.has(id));
  return { auth, loaded };
}

describe('the subagents of an API run', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockValidateAgentModel.mockResolvedValue({ isValid: true });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) =>
      makeConfig(agent.id),
    );
  });

  /** Calls a child as the SDK does. */
  const call = (
    child: LazySubagentAgent,
    signal = new AbortController().signal,
    executionId = 'call',
  ) => {
    const context = { signal, executionId, parentRunId: 'parent' } as SubagentResolveContext;
    return child.settle!(context, async (): Promise<GraphSubagentHostConfig> => {
      return child.resolve(context) as Promise<GraphSubagentHostConfig>;
    });
  };

  const directParams = (root: GraphSubagentHostConfig) => ({
    req: makeReq(),
    res: makeRes(),
    primaryConfig: root,
    rootConfigs: [root],
    allowedProviders: new Set<string>(),
    getEndpointModels: async () => ({}),
    loadTools: jest.fn(),
    resourceType: ResourceType.REMOTE_AGENT,
  });

  it.each([true, false])(
    'advertises permitted targets only and initializes the selected child with allowSelf=%s',
    async (allowSelf) => {
      const root: GraphSubagentHostConfig = {
        ...makeConfig('A'),
        subagents: {
          enabled: true,
          allowSelf,
          agent_ids: ['A', 'B', 'C', 'B', 'denied', 'missing'],
        },
      };
      const getAgent = jest.fn(async ({ id }: { id: string }) =>
        id === 'missing'
          ? null
          : {
              ...makeAgent(id),
              ...(id === 'B' && {
                subagents: {
                  enabled: true,
                  allowSelf: false,
                  agent_ids: ['C', 'leaf', 'denied', 'A'],
                },
              }),
            },
      );
      const checkPermission = jest.fn(async ({ resourceId }) => resourceId !== 'mongo-denied');
      const prepareSelectedAgent = jest.fn().mockResolvedValue(undefined);
      mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => ({
        ...makeConfig(agent.id),
        subagents: agent.subagents,
        userMCPAuthMap: { [agent.id]: { token: agent.id } },
      }));
      const { auth, loaded } = await setUp(directParams(root), {
        getAgent,
        checkPermission,
        prepareSelectedAgent,
      });
      expect(root.subagents?.allowSelf).toBe(allowSelf);
      expect(root.lazySubagentConfigs?.map(({ id }) => id)).toEqual(['B', 'C']);
      const nested = root.lazySubagentConfigs![0].lazySubagentConfigs;
      expect(nested?.map(({ id }) => id)).toEqual(['C', 'leaf']);
      expect(nested?.[0].configId).toBe(root.lazySubagentConfigs![1].configId);
      expect(loaded()).toEqual([]);
      expect(mockInitializeAgent).not.toHaveBeenCalled();
      expect(getAgent).toHaveBeenCalledTimes(5);
      expect(checkPermission.mock.calls.map(([params]) => params)).toEqual(
        ['B', 'C', 'denied', 'leaf'].map((id) => ({
          userId: 'u1',
          role: 'USER',
          resourceType: ResourceType.REMOTE_AGENT,
          resourceId: 'mongo-' + id,
        })),
      );
      const selected = await call(root.lazySubagentConfigs![0]);
      expect(selected.lazySubagentConfigs).toBe(nested);
      expect(getAgent).toHaveBeenCalledTimes(6);
      expect(prepareSelectedAgent).toHaveBeenCalledWith(selected);
      expect(loaded()).toEqual(['B']);
      expect(auth).toEqual({ B: { token: 'B' } });
    },
  );

  describe('that run outside LibreChat', () => {
    const a2a = { card: 'https://travel.example.com/card.json' };
    const sdkRuntimes = {
      travel: { roles: ['USER'], a2a },
      payroll: { roles: ['ADMIN'], a2a },
    };
    const bind = (agent: Agent, id: string): Agent => ({
      ...agent,
      sdk_runtime: { id, protocolVersion: 1 },
    });
    const store = (id: string): Agent => {
      if (id === 'remote') return bind(makeAgent(id), 'travel');
      if (id === 'forbidden') return bind(makeAgent(id), 'payroll');
      if (id === 'gone') return bind(makeAgent(id), 'removed');
      return makeAgent(id);
    };
    const root = (subagents: Partial<Agent['subagents']>): GraphSubagentHostConfig => ({
      ...makeConfig('A'),
      subagents: { enabled: true, allowSelf: false, ...subagents },
    });

    it('are offered to a role that may use their runtime, and need no setup', async () => {
      const config = root({ agent_ids: ['remote', 'forbidden', 'gone', 'local'] });
      const { loaded } = await setUp(directParams(config), {
        sdkRuntimes,
        getAgent: async ({ id }) => store(id),
        checkPermission: async () => true,
      });
      expect(config.lazySubagentConfigs?.map(({ id }) => id)).toEqual(['remote', 'local']);
      const [remote] = config.lazySubagentConfigs ?? [];
      expect(remote.a2a).toMatchObject({ runtimeId: 'travel', options: a2a });
      const context = { signal: new AbortController().signal } as SubagentResolveContext;
      await expect(remote.resolve(context)).resolves.toMatchObject({ id: 'remote' });
      expect(mockInitializeAgent).not.toHaveBeenCalled();
      expect(loaded()).toEqual([]);
    });

    it.each([
      ['their sharing ended', undefined, false],
      ['they were bound to another agent', 'payroll', true],
    ])('are checked again at the call: %s', async (_name, runtime, shared) => {
      const config = root({ agent_ids: ['remote'] });
      let listed = false;
      await setUp(directParams(config), {
        sdkRuntimes,
        getAgent: async ({ id }) => (listed && runtime ? bind(makeAgent(id), runtime) : store(id)),
        checkPermission: async () => !listed || shared,
      });
      listed = true;
      const [remote] = config.lazySubagentConfigs ?? [];
      const context = { signal: new AbortController().signal } as SubagentResolveContext;
      await expect(remote.resolve(context)).rejects.toThrow();
    });

    it('leave out a team that they are part of, and the run goes on', async () => {
      const config = root({
        agent_ids: ['local'],
        graphsEnabled: true,
        graphs: [
          {
            type: 'team',
            name: 'Team',
            description: 'A team',
            agent_ids: ['remote', 'local'],
            edges: [{ from: 'local', to: 'remote', edgeType: 'direct' }],
            entry_agent_id: 'local',
            result_agent_id: 'remote',
          },
        ],
      });
      await setUp(directParams(config), {
        sdkRuntimes,
        getAgent: async ({ id }) => store(id),
        checkPermission: async () => true,
      });
      expect(config.subagentGraphConfigs).toEqual([]);
      expect(config.lazySubagentConfigs?.map(({ id }) => id)).toEqual(['local']);
    });
  });

  it('keeps the healthy sibling usable and fails closed when the selected child requires unavailable MCP tools', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('A'),
      subagents: { enabled: true, agent_ids: ['unavailable', 'healthy'] },
    };
    const failure = Object.assign(new Error('The configured MCP tools are unavailable.'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
    });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      if (agent.id === 'unavailable') throw failure;
      return makeConfig(agent.id);
    });
    const { loaded } = await setUp(directParams(root), {
      getAgent: async ({ id }) => makeAgent(id),
      checkPermission: async () => true,
    });
    expect(mockInitializeAgent).not.toHaveBeenCalled();
    const [unavailable, healthy] = root.lazySubagentConfigs!;
    await expect(call(healthy)).resolves.toMatchObject({ id: 'healthy' });
    await expect(call(unavailable)).rejects.toBe(failure);
    expect(loaded()).toEqual(['healthy']);
  });

  it.each(['revoked', 'edited', 'cancelled', 'policy'])(
    'fails selected initialization when %s',
    async (reason) => {
      const root: GraphSubagentHostConfig = {
        ...makeConfig('root'),
        subagents: { enabled: true, agent_ids: ['child'] },
      };
      const getAgent = jest.fn(async () => makeAgent('child'));
      const checkPermission = jest.fn(async () => true);
      const failure = new Error(reason);
      const prepareSelectedAgent = jest.fn(async () => {
        if (reason === 'policy') throw failure;
      });
      const { loaded } = await setUp(directParams(root), {
        getAgent,
        checkPermission,
        prepareSelectedAgent,
      });
      const cancellation = new AbortController();
      if (reason === 'revoked') checkPermission.mockResolvedValue(false);
      if (reason === 'edited')
        getAgent.mockResolvedValue({ ...makeAgent('child'), instructions: 'updated' });
      if (reason === 'cancelled') cancellation.abort(failure);
      const selected = call(root.lazySubagentConfigs![0], cancellation.signal);
      if (reason === 'policy' || reason === 'cancelled') {
        await expect(selected).rejects.toBe(failure);
      } else if (reason === 'revoked') {
        await expect(selected).rejects.toThrow('You no longer have access to subagent child.');
      } else {
        await expect(selected).rejects.toThrow(
          'Subagent child changed before it could be initialized.',
        );
      }
      expect(loaded()).toEqual([]);
      if (reason !== 'policy') expect(mockInitializeAgent).not.toHaveBeenCalled();
    },
  );

  it('bounds direct fan-out before queuing lookups', async () => {
    const ids = Array.from({ length: MAX_SUBAGENT_GRAPH_NODES + 1 }, (_, i) => String(i));
    const root = { ...makeConfig('root'), subagents: { enabled: true, agent_ids: ids } };
    const getAgent = jest.fn(async ({ id }) => makeAgent(id));
    await expect(
      setUp(directParams(root), {
        getAgent,
        checkPermission: async () => true,
      }),
    ).rejects.toThrow('unique agents');
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('reuses the initialized handoff and excludes its denied references without another lookup', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['handoff', 'denied'] },
    };
    const handoff = makeConfig('handoff');
    const getAgent = jest.fn();
    await setUp(
      { ...directParams(root), rootConfigs: [root, handoff], skippedAgentIds: new Set(['denied']) },
      {
        getAgent,
        checkPermission: async () => true,
      },
    );
    expect(root.subagentAgentConfigs).toEqual([handoff]);
    expect(root.lazySubagentConfigs).toEqual([]);
    expect(getAgent).not.toHaveBeenCalled();
    expect(mockInitializeAgent).not.toHaveBeenCalled();
  });

  it.each(['complete', 'cancel'])(
    'bounds sibling projection and preserves order on %s',
    async (mode) => {
      const ids = ['a', 'b', 'c', 'd'];
      const root: GraphSubagentHostConfig = {
        ...makeConfig('root'),
        subagents: { enabled: true, allowSelf: false, agent_ids: ids },
      };
      const owner = new AbortController();
      const pending = new Map<string, () => void>();
      const started: string[] = [];
      const discovering = setUp(
        {
          ...directParams(root),
          req: {
            ...makeReq(),
            config: { concurrency: { connectedAgentLoads: 2 } },
          } as ServerRequest,
          signal: owner.signal,
        },
        {
          getAgent: async ({ id }) => ({
            ...makeAgent(id),
            ...(id === 'a' && { subagents: { enabled: true, allowSelf: false, agent_ids: ['d'] } }),
          }),
          checkPermission: async ({ resourceId }) => {
            const id = String(resourceId).replace('mongo-', '');
            started.push(id);
            await new Promise<void>((resolve) => pending.set(id, resolve));
            return true;
          },
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(started).toEqual(ids.slice(0, 2));
      if (mode === 'cancel') {
        owner.abort(new Error('Cancelled discovery'));
        await expect(discovering).rejects.toThrow('Cancelled discovery');
        pending.forEach((release) => release());
        await new Promise((resolve) => setImmediate(resolve));
        expect(started).toEqual(ids.slice(0, 2));
        return;
      }
      pending.get('b')!();
      await new Promise((resolve) => setImmediate(resolve));
      expect(started).toEqual(ids.slice(0, 3));
      pending.get('c')!();
      await new Promise((resolve) => setImmediate(resolve));
      expect(started).toEqual(ids);
      pending.forEach((release) => release());
      await discovering;
      expect(root.lazySubagentConfigs?.map(({ id }) => id)).toEqual(ids);
      expect(root.lazySubagentConfigs?.[0].lazySubagentConfigs?.map(({ id }) => id)).toEqual(['d']);
      expect(started).toEqual(ids);
    },
  );

  it('keeps primary and handoff configs on their admitted routes when a selected child reuses them', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, allowSelf: false, agent_ids: ['relay'] },
    };
    const handoff = makeConfig('handoff');
    const team = {
      type: 'team',
      name: 'Team',
      description: 'Work',
      agent_ids: ['relay', 'root', 'handoff'],
      entry_agent_id: 'relay',
      result_agent_id: 'handoff',
      edges: [],
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => ({
      ...makeAgent(id),
      ...(id === 'relay' && { subagents: { enabled: true, graphs: [team] } }),
    }));
    const revoked = new Set<string>();
    const { loaded } = await setUp(
      { ...directParams(root), rootConfigs: [root, handoff] },
      {
        getAgent,
        checkPermission: async ({ resourceId }) => !revoked.has(String(resourceId)),
      },
    );
    const [relay] = root.lazySubagentConfigs!;
    for (let i = 0; i < 2; i++) {
      const selected = await call(relay);
      const members = selected.subagentGraphConfigs![0].memberConfigs;
      expect(members[0]).toBe(selected);
      expect(members[1]).toBe(root);
      expect(members[2]).toBe(handoff);
    }
    revoked.add('mongo-handoff');
    await expect(call(relay)).rejects.toThrow('You no longer have access to subagent handoff.');
    revoked.clear();
    getAgent.mockImplementation(async ({ id }) => ({
      ...makeAgent(id),
      ...(id === 'root' && { instructions: 'edited' }),
      ...(id === 'relay' && { subagents: { enabled: true, graphs: [team] } }),
    }));
    await expect(call(relay)).rejects.toThrow(
      'Subagent root changed before it could be initialized.',
    );
    expect(mockInitializeAgent.mock.calls.every(([{ agent }]) => agent.id === 'relay')).toBe(true);
    expect(loaded()).toEqual(['relay']);
  });

  it('checks saved teams hosted by a lazy child and initializes their members only on selection', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['relay', 'denied'] },
    };
    const team = (type: string, id: string) => ({
      type,
      name: type,
      description: 'Work',
      agent_ids: ['relay', id],
      entry_agent_id: 'relay',
      result_agent_id: id,
      edges: [],
    });
    const getAgent = jest.fn(async ({ id }: { id: string }) => ({
      ...makeAgent(id),
      ...(id === 'relay' && {
        subagents: {
          enabled: true,
          graphs: [team('available', 'member'), team('incomplete', 'denied')],
        },
      }),
    }));
    const { loaded } = await setUp(directParams(root), {
      getAgent,
      checkPermission: async ({ resourceId }) => resourceId !== 'mongo-denied',
    });
    expect(getAgent.mock.calls.map(([query]) => query.id)).toEqual(['relay', 'denied', 'member']);
    expect(logger.warn).toHaveBeenCalledWith(
      '[setUpSubagents] Skipping incomplete graph subagent',
      {
        parentAgentId: 'relay',
        graphType: 'incomplete',
        expectedMemberCount: 2,
        resolvedMemberCount: 1,
      },
    );
    expect(loaded()).toEqual([]);
    expect(root.lazySubagentConfigs![0].subagentGraphMemberMetadata?.map(({ id }) => id)).toEqual([
      'relay',
      'member',
    ]);
    const relay = await call(root.lazySubagentConfigs![0]);
    expect(
      relay.subagentGraphConfigs?.map(({ definition, memberConfigs }) => [
        definition.type,
        memberConfigs.map(({ id }) => id),
      ]),
    ).toEqual([['available', ['relay', 'member']]]);
    expect(loaded()).toEqual(['relay', 'member']);
    const failure = Object.assign(new Error('MCP unavailable'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
    });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      if (agent.id === 'member') throw failure;
      return makeConfig(agent.id);
    });
    await expect(call(root.lazySubagentConfigs![0])).rejects.toBe(failure);
  });

  it('bounds repeated diamond expansion even when there are few unique agents', async () => {
    const ids = (level: number) => [0, 1, 2, 3].map((n) => level + '-' + n);
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, allowSelf: false, agent_ids: ids(1) },
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => {
      const level = Number(id.split('-')[0]);
      return {
        ...makeAgent(id),
        ...(level < 4 && {
          subagents: { enabled: true, allowSelf: false, agent_ids: ids(level + 1) },
        }),
      };
    });
    await expect(
      setUp(directParams(root), {
        getAgent,
        checkPermission: async () => true,
      }),
    ).rejects.toThrow('expanded entries');
    expect(getAgent.mock.calls.length).toBeLessThanOrEqual(16);
    expect(mockInitializeAgent).not.toHaveBeenCalled();
  });

  it('rejects a child cancelled during initialization without publishing its context', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['child'] },
    };
    const start = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<InitializedAgent>();
    mockInitializeAgent.mockImplementation(async () => {
      start.resolve();
      return finish.promise;
    });
    const parent = new AbortController();
    const child = new AbortController();
    const { loaded } = await setUp(
      { ...directParams(root), signal: parent.signal },
      {
        getAgent: async ({ id }) => makeAgent(id),
        checkPermission: async () => true,
      },
    );
    const resolving = call(root.lazySubagentConfigs![0], child.signal);
    await start.promise;
    const reason = new Error('parent cancelled during child initialization');
    parent.abort(reason);
    await expect(resolving).rejects.toBe(reason);
    finish.resolve(makeConfig('child'));
    expect(loaded()).toEqual([]);
  });

  it('bounds explicit nesting before initializing the first over-depth child', async () => {
    const child = (id: string) => ({ enabled: true, agent_ids: [String(Number(id) + 1)] });
    const root = { ...makeConfig('0'), subagents: child('0') };
    const getAgent = jest.fn(async ({ id }: { id: string }) => ({
      ...makeAgent(id),
      subagents: child(id),
    }));
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => ({
      ...makeConfig(agent.id),
      subagents: child(agent.id),
    }));
    await expect(
      setUp(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig: root,
          rootConfigs: [root],
          allowedProviders: new Set(),
          getEndpointModels: async () => ({}),
          loadTools: jest.fn(),
        },
        { getAgent, checkPermission: async () => true },
      ),
    ).rejects.toThrow('maximum depth');
    expect(getAgent).toHaveBeenCalledTimes(MAX_SUBAGENT_DEPTH);
  });

  it('admits the same 50 graph members behind a discovered handoff as resume preflight', async () => {
    const edges: GraphEdge[] = [{ from: 'primary', to: 'handoff', edgeType: 'handoff' }];
    const primaryConfig: GraphSubagentHostConfig = makeConfig('primary', edges);
    const ids = Array.from({ length: MAX_SUBAGENT_GRAPH_NODES }, (_, index) => `member-${index}`);
    primaryConfig.subagents = {
      enabled: false,
      graphsEnabled: true,
      graphs: [0, 25].map((start) => {
        const members = ids.slice(start, start + 25);
        return {
          type: `team-${start}`,
          name: 'Team',
          description: 'Work',
          agent_ids: members,
          entry_agent_id: members[0],
          result_agent_id: members[members.length - 1],
          edges: members
            .slice(1)
            .map((id, index) => ({ from: members[index], to: id, edgeType: 'direct' as const })),
        };
      }),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => makeAgent(id));
    const params = {
      req: makeReq(),
      res: makeRes(),
      primaryConfig,
      allowedProviders: new Set<string>(),
      getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
      loadTools: jest.fn(),
    };
    const deps = {
      getAgent,
      checkPermission: jest.fn().mockResolvedValue(true),
    };
    const discovered = await discoverConnectedAgents(params, { ...deps, db: {} as never });
    const rootConfigs = [primaryConfig, ...discovered.agentConfigs.values()];
    await setUp({ ...params, rootConfigs }, deps);
    expect(rootConfigs.map(({ id }) => id)).toEqual(['primary', 'handoff']);
    expect(primaryConfig.subagentGraphConfigs).toHaveLength(2);
    expect(
      primaryConfig.subagentGraphConfigs?.flatMap(({ memberConfigs }) =>
        memberConfigs.map(({ id }) => id),
      ),
    ).toEqual(ids);
    expect(getAgent).toHaveBeenCalledTimes(MAX_SUBAGENT_GRAPH_NODES + 1);
    getAgent.mockClear();
    const snapshots = await getResumeAgentSnapshot({
      primaryAgent: { ...makeAgent('primary', edges), subagents: primaryConfig.subagents },
      capabilities: ['subagent_graphs'],
      getAgent,
      canAccessAgent: async () => true,
    });
    expect(new Set(snapshots.map(({ id }) => id))).toEqual(new Set(['primary', 'handoff', ...ids]));
    expect(getAgent).toHaveBeenCalledTimes(MAX_SUBAGENT_GRAPH_NODES + 1);
  });

  it('resolves a complete graph team while reusing the primary config', async () => {
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.userMCPAuthMap = { primary: { token: 'primary-token' } };
    primaryConfig.subagents = {
      enabled: true,
      graphs: [
        {
          type: 'team',
          name: 'Team',
          description: 'A remote graph team',
          agent_ids: ['A', 'B'],
          edges: [{ from: 'A', to: 'B', edgeType: 'direct' }],
          entry_agent_id: 'A',
          result_agent_id: 'B',
        },
      ],
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => makeAgent(id));
    mockInitializeAgent.mockImplementationOnce(async ({ agent }: { agent: Agent }) => ({
      ...makeConfig(agent.id),
      userMCPAuthMap: { graph: { token: 'graph-token' } },
    }));

    const { auth, loaded } = await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        rootConfigs: [primaryConfig],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
        statefulSessionsAvailable: true,
        allowedStatefulCodeEnvironments: ['user'],
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(getAgent).toHaveBeenCalledWith({ id: 'B' });
    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        statefulSessionsAvailable: true,
        allowedStatefulCodeEnvironments: ['user'],
      }),
      expect.anything(),
    );
    expect(loaded()).toEqual(['B']);
    expect(primaryConfig.subagentGraphConfigs).toEqual([
      expect.objectContaining({
        memberConfigs: [primaryConfig, expect.objectContaining({ id: 'B' })],
      }),
    ]);
    expect(auth).toEqual({
      primary: { token: 'primary-token' },
      graph: { token: 'graph-token' },
    });
  });

  it('propagates owning-run cancellation while resolving a graph member', async () => {
    const controller = new AbortController();
    controller.abort();
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.subagents = {
      enabled: true,
      graphs: [
        {
          type: 'team',
          name: 'Team',
          description: 'A remote graph team',
          agent_ids: ['A', 'B'],
          edges: [{ from: 'A', to: 'B', edgeType: 'direct' }],
          entry_agent_id: 'A',
          result_agent_id: 'B',
        },
      ],
    };

    await expect(
      setUp(
        {
          req: makeReq(),
          res: makeRes(),
          signal: controller.signal,
          primaryConfig,
          rootConfigs: [primaryConfig],
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
          resourceType: 'remote_agent',
        },
        {
          getAgent: jest.fn(async ({ id }: { id: string }) => makeAgent(id)),
          checkPermission: jest.fn().mockResolvedValue(true),
        },
      ),
    ).rejects.toBe(controller.signal.reason);
  });

  it('does not charge initialized root members against the graph load budget', async () => {
    const rootConfigs = Array.from({ length: MAX_SUBAGENT_GRAPH_NODES }, (_, index) => {
      const config = makeConfig(`root_${index}`) as GraphSubagentHostConfig;
      config.subagents = {
        enabled: true,
        graphs: [
          {
            type: `self_team_${index}`,
            name: `Self team ${index}`,
            description: 'Reuses an initialized root',
            agent_ids: [config.id],
            edges: [],
            entry_agent_id: config.id,
            result_agent_id: config.id,
          },
        ],
      };
      return config;
    });
    const finalRoot = rootConfigs[rootConfigs.length - 1];
    finalRoot.subagents?.graphs?.push({
      type: 'external_team',
      name: 'External team',
      description: 'Still has room for a real member load',
      agent_ids: ['external_member'],
      edges: [],
      entry_agent_id: 'external_member',
      result_agent_id: 'external_member',
    });
    const getAgent = jest.fn(async ({ id }: { id: string }) => makeAgent(id));

    await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig: rootConfigs[0],
        rootConfigs,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(getAgent).toHaveBeenCalledWith({ id: 'external_member' });
    expect(finalRoot.subagentGraphConfigs).toHaveLength(2);
  });

  it('omits the whole graph when a member lacks remote VIEW access', async () => {
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.subagents = {
      enabled: true,
      graphs: [
        {
          type: 'team',
          name: 'Team',
          description: 'A remote graph team',
          agent_ids: ['A', 'B'],
          edges: [{ from: 'A', to: 'B', edgeType: 'direct' }],
          entry_agent_id: 'A',
          result_agent_id: 'B',
        },
      ],
    };

    await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        rootConfigs: [primaryConfig],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
      },
      {
        getAgent: jest.fn(async ({ id }: { id: string }) => makeAgent(id)),
        checkPermission: jest.fn().mockResolvedValue(false),
      },
    );

    expect(primaryConfig.subagentGraphConfigs).toEqual([]);
    expect(mockInitializeAgent).not.toHaveBeenCalled();
  });

  it('caches successful members from an incomplete team for later teams', async () => {
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.subagents = {
      enabled: true,
      graphs: [
        {
          type: 'incomplete',
          name: 'Incomplete team',
          description: 'Contains a missing member',
          agent_ids: ['B', 'missing'],
          edges: [{ from: 'B', to: 'missing', edgeType: 'direct' }],
          entry_agent_id: 'B',
          result_agent_id: 'missing',
        },
        {
          type: 'complete',
          name: 'Complete team',
          description: 'Reuses the successful member',
          agent_ids: ['B'],
          edges: [],
          entry_agent_id: 'B',
          result_agent_id: 'B',
        },
      ],
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) =>
      id === 'missing' ? null : makeAgent(id),
    );

    const { loaded } = await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        rootConfigs: [primaryConfig],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(2);
    expect(mockInitializeAgent).toHaveBeenCalledTimes(1);
    expect(loaded()).toEqual(['B']);
    expect(primaryConfig.subagentGraphConfigs).toEqual([
      expect.objectContaining({ memberConfigs: [expect.objectContaining({ id: 'B' })] }),
    ]);
  });

  it('caches failed members across incomplete teams', async () => {
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.subagents = {
      enabled: true,
      graphs: ['first', 'second'].map((suffix) => ({
        type: `incomplete_${suffix}`,
        name: `Incomplete ${suffix}`,
        description: 'Reuses the same missing member',
        agent_ids: ['missing'],
        edges: [],
        entry_agent_id: 'missing',
        result_agent_id: 'missing',
      })),
    };
    const getAgent = jest.fn().mockResolvedValue(null);

    await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        rootConfigs: [primaryConfig],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
      },
      {
        getAgent,
        checkPermission: jest.fn(),
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(primaryConfig.subagentGraphConfigs).toEqual([]);
  });

  it('counts distinct failed attempts against the request-wide member limit', async () => {
    const firstMemberIds = Array.from({ length: 32 }, (_, index) => `missing_first_${index}`);
    const overflowMemberIds = Array.from({ length: 20 }, (_, index) => `missing_overflow_${index}`);
    const primaryConfig = makeConfig('A') as GraphSubagentHostConfig;
    primaryConfig.subagents = {
      enabled: true,
      graphs: [
        {
          type: 'first_missing_team',
          name: 'First missing team',
          description: 'Consumes the attempted-member budget',
          agent_ids: firstMemberIds,
          edges: [],
          entry_agent_id: firstMemberIds[0],
          result_agent_id: firstMemberIds[firstMemberIds.length - 1],
        },
        {
          type: 'overflow_missing_team',
          name: 'Overflow missing team',
          description: 'Must be skipped before member lookup',
          agent_ids: overflowMemberIds,
          edges: [],
          entry_agent_id: overflowMemberIds[0],
          result_agent_id: overflowMemberIds[overflowMemberIds.length - 1],
        },
      ],
    };
    const getAgent = jest.fn().mockResolvedValue(null);

    await setUp(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        rootConfigs: [primaryConfig],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'remote_agent',
      },
      {
        getAgent,
        checkPermission: jest.fn(),
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(firstMemberIds.length);
    expect(primaryConfig.subagentGraphConfigs).toEqual([]);
  });

  const savedTeam = (ids: string[]) => ({
    type: 'team',
    name: 'Team',
    description: 'Work',
    agent_ids: ids,
    edges: [],
    entry_agent_id: ids[0],
    result_agent_id: ids[ids.length - 1],
  });
  const numbered = (count: number) => Array.from({ length: count }, (_, index) => `m${index}`);

  it('checks the name and description of each child before it is listed', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['child'] },
    };
    const params = directParams(root);
    const filtered = {
      ...params,
      req: {
        ...params.req,
        config: { filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } } },
      } as unknown as ServerRequest,
    };
    await expect(
      setUp(filtered, {
        getAgent: async ({ id }) => ({
          ...makeAgent(id),
          description: 'Uses sk-abcdefghijklmnopqrstuvwx',
        }),
        checkPermission: async () => true,
      }),
    ).rejects.toMatchObject({ code: expect.any(String) });
  });

  it('lists a child without the team that has too many agents', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['child'] },
    };
    await setUp(directParams(root), {
      getAgent: async ({ id }) => ({
        ...makeAgent(id),
        ...(id === 'child' && {
          subagents: { enabled: true, graphs: [savedTeam(numbered(MAX_SUBAGENT_GRAPH_NODES))] },
        }),
      }),
      checkPermission: async () => true,
    });
    const [child] = root.lazySubagentConfigs!;
    expect(child.subagentGraphMemberMetadata).toEqual([]);
    expect((await call(child)).subagentGraphConfigs).toEqual([]);
  });

  it('does not count a handoff agent that is also a child towards the limit', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: {
        enabled: true,
        allowSelf: false,
        agent_ids: ['handoff', ...numbered(MAX_SUBAGENT_GRAPH_NODES)],
      },
    };
    await setUp(
      { ...directParams(root), rootConfigs: [root, makeConfig('handoff')] },
      {
        getAgent: async ({ id }) => makeAgent(id),
        checkPermission: async () => true,
      },
    );
    expect(root.lazySubagentConfigs).toHaveLength(MAX_SUBAGENT_GRAPH_NODES);
    expect(root.subagentAgentConfigs).toHaveLength(1);
  });

  it('sets up the team of a child again for each call, and places only those members', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: {
        enabled: true,
        allowSelf: false,
        agent_ids: ['child'],
        graphs: [savedTeam(['own'])],
      },
    };
    const place = jest.fn();
    await setUp(directParams(root), {
      getAgent: async ({ id }) => ({
        ...makeAgent(id),
        ...(id === 'child' && { subagents: { enabled: true, graphs: [savedTeam(['member'])] } }),
      }),
      checkPermission: async () => true,
      place,
    });
    const initialized = () => mockInitializeAgent.mock.calls.map(([{ agent }]) => agent.id);
    expect(initialized()).toEqual(['own']);
    expect(place).not.toHaveBeenCalled();

    const [child] = root.lazySubagentConfigs!;
    expect(child).not.toHaveProperty('learningAclId');
    for (const executionId of ['first', 'second']) {
      await call(child, undefined, executionId);
    }
    expect(initialized()).toEqual(['own', 'child', 'member', 'child', 'member']);
    expect(place.mock.calls.map(([id]) => id)).toEqual(['child', 'member', 'child', 'member']);
  });
});
