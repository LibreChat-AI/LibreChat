import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PermissionBits,
  MAX_SUBAGENT_DEPTH,
  ErrorTypes,
  EModelEndpoint,
  MAX_SUBAGENT_GRAPH_NODES,
} from 'librechat-data-provider';
import type { Agent, GraphEdge } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { Response } from 'express';
import type { GraphSubagentHostConfig } from './discovery';
import type { InitializedAgent } from './initialize';
import type { ServerRequest } from '~/types';
import { modelSpecAgentId } from './specs';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const mockInitializeAgent = jest.fn();
jest.mock('./initialize', () => ({
  initializeAgent: (...args: unknown[]) => mockInitializeAgent(...args),
}));

const mockValidateAgentModel = jest.fn();
jest.mock('./validation', () => ({
  validateAgentModel: (...args: unknown[]) => mockValidateAgentModel(...args),
}));

import {
  resolveSubagentGraphs,
  discoverConnectedAgents,
  createRemoteSubagentCodeRouting,
} from './discovery';
import { config } from './chat/__tests__/helpers/agents';
import { getResumeAgentSnapshot } from './hitl/inspection';

const makeReq = (userId = 'u1', role = 'USER'): ServerRequest =>
  ({
    user: { id: userId, role },
  }) as unknown as ServerRequest;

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

describe('discoverConnectedAgents', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockValidateAgentModel.mockResolvedValue({ isValid: true });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) =>
      makeConfig(agent.id),
    );
  });

  it('returns empty configs and no edges for a single agent with no edges', async () => {
    const primaryConfig = makeConfig('A');
    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent: jest.fn(),
        checkPermission: jest.fn(),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.size).toBe(0);
    expect(result.edges).toEqual([]);
    expect(result.skippedAgentIds.size).toBe(0);
  });

  it('discovers handoff targets via BFS across a multi-hop chain A -> B -> C', async () => {
    const edgesAB: GraphEdge[] = [{ from: 'A', to: 'B', edgeType: 'handoff' }];
    const edgesBC: GraphEdge[] = [{ from: 'B', to: 'C', edgeType: 'handoff' }];
    const primaryConfig = makeConfig('A', edgesAB);

    const agents: Record<string, Agent> = {
      B: makeAgent('B', edgesBC),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agents[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);

    const onAgentInitialized = jest.fn();

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
        onAgentInitialized,
      },
    );

    expect(getAgent).toHaveBeenCalledWith({ id: 'B' });
    expect(getAgent).toHaveBeenCalledWith({ id: 'C' });
    expect(result.agentConfigs.size).toBe(2);
    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.edges).toHaveLength(2);
    expect(onAgentInitialized).toHaveBeenCalledTimes(2);
    expect(onAgentInitialized.mock.calls.map((c) => c[0])).toEqual(['B', 'C']);
  });

  it("does not give a saved handoff agent the primary conversation's model spec", async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        endpointOption: { endpoint: EModelEndpoint.agents, spec: 'primary-spec' },
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent: jest.fn(async () => makeAgent('B', [])),
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledTimes(1);
    expect(mockInitializeAgent.mock.calls[0][0].modelSpec).toBeUndefined();
  });

  it('validates each referenced agent through the endpoint model loader', async () => {
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);
    const agents: Record<string, Agent> = {
      B: { ...makeAgent('B'), provider: 'anthropic' } as Agent,
      C: makeAgent('C'),
    };
    const getEndpointModels = jest.fn(async () => ({}));

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels,
        loadTools: jest.fn(),
      },
      {
        getAgent: jest.fn(async ({ id }: { id: string }) => agents[id] ?? null),
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockValidateAgentModel).toHaveBeenCalledTimes(2);
    for (const [params] of mockValidateAgentModel.mock.calls) {
      expect(params.getEndpointModels).toBe(getEndpointModels);
      expect(params).not.toHaveProperty('modelsConfig');
    }
    expect(
      mockValidateAgentModel.mock.calls.map(([params]) => params.agent.provider).sort(),
    ).toEqual(['anthropic', 'openai']);
  });

  it('skips orphaned agents and filters out edges pointing at them', async () => {
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'MISSING', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const getAgent = jest.fn(async ({ id }: { id: string }) =>
      id === 'B' ? makeAgent('B', []) : null,
    );
    const checkPermission = jest.fn().mockResolvedValue(true);
    const onAgentSkipped = jest.fn();

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
        onAgentSkipped,
      },
    );

    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('MISSING')).toBe(false);
    expect(result.skippedAgentIds.has('MISSING')).toBe(true);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].to).toBe('B');
    expect(onAgentSkipped).toHaveBeenCalledWith('MISSING');
  });

  it('skips sub-agents the user lacks VIEW permission on and filters their edges', async () => {
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'FORBIDDEN', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      FORBIDDEN: makeAgent('FORBIDDEN', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-FORBIDDEN',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('FORBIDDEN')).toBe(false);
    expect(result.skippedAgentIds.has('FORBIDDEN')).toBe(true);
    expect(result.edges.map((e) => e.to)).toEqual(['B']);
  });

  it('forces `endpoint: agents` on sub-agent init so allowedProviders is always enforced', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        // Caller passes a non-agents endpoint (e.g. the OpenAI-compat
        // controllers do this — endpoint = primary provider)
        endpointOption: { endpoint: EModelEndpoint.openAI, model_parameters: {} },
        allowedProviders: new Set(['openai']),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    // The helper must override `endpoint` to 'agents' so
    // `isAgentsEndpoint` is true and the allowedProviders guard in
    // `initializeAgent` actually runs for sub-agents.
    expect(mockInitializeAgent).toHaveBeenCalled();
    const initArgs = mockInitializeAgent.mock.calls[0][0];
    expect(initArgs.endpointOption.endpoint).toBe(EModelEndpoint.agents);
  });

  it('forwards codeEnvAvailable to every handoff initializeAgent call', async () => {
    /* Pre-Phase 8, a handoff sub-agent with `tools: ['execute_code']`
       got `CodeExecutionToolDefinition` registered unconditionally via
       the legacy registry path. Phase 8 replaced that with a
       `params.codeEnvAvailable`-gated expansion inside `initializeAgent`;
       if discovery forgets to forward the primary's capability flag,
       handoff agents lose `bash_tool` + `read_file` even though the
       primary had them. Pin the pass-through so regressions surface. */
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        codeEnvAvailable: true,
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ codeEnvAvailable: true }),
      expect.anything(),
    );
  });

  /** A handoff agent re-hydrates the same conversation's prior-turn files, so
   *  it has to prime them on exactly the terms its parent did — forgetting this
   *  gives a denied role its search files back one hop later. */
  it.each([true, false, undefined])(
    'forwards fileSearchAvailable=%s verbatim to every handoff initializeAgent call',
    async (fileSearchAvailable) => {
      const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
      const getAgent = jest.fn(async () => makeAgent('B', []));
      const checkPermission = jest.fn().mockResolvedValue(true);

      await discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig,
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
          fileSearchAvailable,
        },
        {
          getAgent,
          checkPermission,
          reportViolation: jest.fn(),
          db: {} as never,
        },
      );

      expect(mockInitializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fileSearchAvailable }),
        expect.anything(),
      );
    },
  );

  /** A handoff agent's provider config can turn native web search on as well, so
   *  dropping the resolver here would leave it ungated one hop later. */
  it('forwards resolveWebSearchGrant to every handoff initializeAgent call', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const resolveWebSearchGrant = jest.fn().mockResolvedValue(false);

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resolveWebSearchGrant,
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ resolveWebSearchGrant }),
      expect.anything(),
    );
  });

  /** Unlike `resolveWebSearchGrant`, there is no default DB-backed resolution path
   *  for a linked agent — dropping the resolver here silently loses its instructions
   *  one hop into a handoff. */
  it('forwards resolveLinkedInstructions and recordLinkedPromptUsage to every handoff initializeAgent call', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    // `ResolveLinkedInstructions` also carries a `recordUse` method (see
    // `./instructions/linked`); a bare `jest.fn()` lacks it.
    const resolveLinkedInstructions = Object.assign(jest.fn(), { recordUse: jest.fn() });

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resolveLinkedInstructions,
        recordLinkedPromptUsage: false,
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ resolveLinkedInstructions, recordLinkedPromptUsage: false }),
      expect.anything(),
    );
  });

  it('forwards normalized request metadata to every handoff initializeAgent call', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);
    const requestBody = {
      messageId: 'message-1',
      conversationId: 'conversation-1',
      parentMessageId: 'parent-1',
    };

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        requestBody,
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ requestBody }),
      expect.anything(),
    );
  });

  it('forwards codeEnvAvailable=false verbatim so handoff agents respect disabled capability', async () => {
    /* Symmetric to the "true" case: when the primary resolved
       `codeEnvAvailable = false`, handoffs must NOT accidentally
       re-enable code execution. The passthrough must preserve `false`
       distinctly from `undefined`. */
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        codeEnvAvailable: false,
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ codeEnvAvailable: false }),
      expect.anything(),
    );
  });

  it('passes the configured resourceType (e.g. REMOTE_AGENT) to checkPermission', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
        resourceType: 'REMOTE_AGENT',
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(checkPermission).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: 'REMOTE_AGENT' }),
    );
  });

  it('prunes sub-agents disconnected from the primary after edge filtering', async () => {
    // Graph: primary A has edges [A->B, B->C] stored directly on A.
    // BFS loads B and C before permission is checked. B is skipped, and
    // both edges reference B so they are filtered out. C was initialized
    // but is now unreachable from A through any surviving edge — it must
    // NOT be returned (otherwise it becomes a stray start node when
    // createRun sees `agents.length > 1`).
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'B', to: 'C', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    // B fails permission, C passes.
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-B',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.edges).toHaveLength(0);
    // C is unreachable once B's edges are filtered → must be pruned.
    expect(result.agentConfigs.has('C')).toBe(false);
    expect(result.agentConfigs.size).toBe(0);
  });

  it('preserves valid routes when one co-source of a multi-source edge is skipped', async () => {
    // Primary A has edge `{ from: ['A','B'], to: 'C' }`, but B lacks
    // VIEW permission. The SDK treats each source independently, so the
    // `A -> C` route is still valid. Discovery must strip B from the
    // edge's sources rather than dropping the whole edge.
    const edges: GraphEdge[] = [{ from: ['A', 'B'], to: 'C', edgeType: 'handoff' }];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    // Only B is forbidden.
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-B',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.agentConfigs.has('B')).toBe(false);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].from).toEqual(['A']);
    expect(result.edges[0].to).toBe('C');
  });

  it('reduces a multi-source barrier to its surviving reachable sources', async () => {
    // Primary A has a single edge `{from: ['A','B'], to: 'C'}`. B loads
    // successfully but has no incoming path from A. The agents SDK adds
    // one LangGraph edge per `from` source (see
    // `agents/src/graphs/MultiAgentGraph.ts`), so `A -> C` is a real
    // routing regardless of B's reachability. Discovery must preserve it:
    // - C reachable via A
    // - edge kept (A source reachable, C dest reachable)
    // - B kept in agentConfigs because it's still referenced by the
    //   surviving edge; otherwise the SDK's `validateEdgeAgents`
    //   safety-net rejects the graph for a missing `from` endpoint.
    const edges: GraphEdge[] = [{ from: ['A', 'B'], to: 'C', edgeType: 'handoff' }];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].from).toEqual(['A', 'B']);
    expect(result.edges[0].to).toBe('C');
  });

  it('advances through a multi-source edge once all sources are reachable', async () => {
    // Two independent paths converge: `A -> B` and `A -> C` both reach
    // the fan-in edge `['B','C'] -> D`. Once both B and C are reachable,
    // D should become reachable in a subsequent fixed-point iteration.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'direct' },
      { from: 'A', to: 'C', edgeType: 'direct' },
      { from: ['B', 'C'], to: 'D', edgeType: 'direct' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
      D: makeAgent('D', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.agentConfigs.has('D')).toBe(true);
    expect(result.edges).toHaveLength(3);
  });

  it('strips unreachable co-sources from surviving multi-source edges (no stray parallel root)', async () => {
    // Primary has `[A -> C, X -> B, [B,C] -> D]`. X is skipped, so
    // `X -> B` is filtered and B loses its only upstream. The fan-in
    // edge `[B,C] -> D` still has C as a reachable source, so it
    // survives — but discovery must strip B from that edge's `from`
    // list and prune B from `agentConfigs`. Leaving B behind would
    // make it an incoming-less agent that `MultiAgentGraph.analyzeGraph`
    // runs as an unintended parallel root.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'C', edgeType: 'handoff' },
      { from: 'X', to: 'B', edgeType: 'handoff' },
      { from: ['B', 'C'], to: 'D', edgeType: 'direct' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
      D: makeAgent('D', []),
      X: makeAgent('X', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    // X is forbidden; B, C, D pass.
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-X',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('X')).toBe(true);
    expect(result.agentConfigs.has('B')).toBe(false);
    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.agentConfigs.has('D')).toBe(true);

    // Every returned edge must reference only reachable agents — no B
    // anywhere, not in a co-source slot and not as a node the SDK would
    // need to register.
    const endpoints = result.edges.flatMap((edge) =>
      [edge.from, edge.to].flatMap((v) => (Array.isArray(v) ? v : [v])),
    );
    expect(endpoints).not.toContain('B');
    // The fan-in edge survived (C is a reachable co-source) but now
    // lists only C as the source.
    const fanInEdge = result.edges.find((edge) => {
      const to = Array.isArray(edge.to) ? edge.to : [edge.to];
      return to.includes('D');
    });
    expect(fanInEdge).toBeDefined();
    expect(fanInEdge!.from).toEqual(['C']);
  });

  it('does not promote a downstream orphan to a parallel start when its only upstream is skipped', async () => {
    // Primary A has `[A -> B, X -> Y]`. X is skipped (no VIEW), Y loads.
    // Y had an incoming edge pre-filter (`X -> Y`), so it's a downstream
    // agent — not a legitimate parallel starting node. When X is
    // skipped, Y becomes a stranded orphan and must be pruned; the
    // weaker "not pre-filter reachable from primary" rule would have
    // incorrectly treated Y as an intentional parallel start.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'X', to: 'Y', edgeType: 'direct' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      X: makeAgent('X', []),
      Y: makeAgent('Y', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    // X is forbidden — should be skipped.
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-X',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('X')).toBe(true);
    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('Y')).toBe(false);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].to).toBe('B');
  });

  it('preserves user-defined parallel-start branches disconnected from the primary', async () => {
    // Primary A has edges `[A -> B, X -> Y]`. The `X -> Y` branch is
    // intentionally disconnected from A — `MultiAgentGraph.analyzeGraph`
    // treats X as a starting node (no incoming edges) and runs it in
    // parallel with A. Discovery must keep this branch intact.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'X', to: 'Y', edgeType: 'direct' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      X: makeAgent('X', []),
      Y: makeAgent('Y', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('X')).toBe(true);
    expect(result.agentConfigs.has('Y')).toBe(true);
    expect(result.edges).toHaveLength(2);
    expect(result.edges.map((e) => e.to).sort()).toEqual(['B', 'Y']);
  });

  it('prunes surviving-but-unreachable edges from the return value (A->B->C->D, B skipped)', async () => {
    // All three edges are stored on the primary A. When B is skipped,
    // `filterOrphanedEdges` removes A->B (to=B) and B->C (from=B) — but
    // `C->D` has no skipped endpoint and would otherwise survive,
    // referencing agents that the reachability pass then prunes from
    // `agentConfigs`. That combination is the exact shape that re-raises
    // the "Found edge ending at unknown node" crash in `createRun`.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'B', to: 'C', edgeType: 'handoff' },
      { from: 'C', to: 'D', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
      D: makeAgent('D', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-B',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(false);
    expect(result.agentConfigs.has('D')).toBe(false);
    // Every returned edge must reference only agents present in
    // `agentConfigs` or the primary — no stranded `C->D` survives.
    for (const edge of result.edges) {
      const endpoints = [edge.from, edge.to].flatMap((v) => (Array.isArray(v) ? v : [v]));
      for (const id of endpoints) {
        expect(id === primaryConfig.id || result.agentConfigs.has(id)).toBe(true);
      }
    }
    expect(result.edges).toHaveLength(0);
  });

  it('does not mutate a sub-agent userMCPAuthMap when merging later sub-agents', async () => {
    // Primary has no MCP auth; first sub-agent (B) seeds `userMCPAuthMap`,
    // and the second sub-agent (C) merges into it. Make sure B's own
    // `config.userMCPAuthMap` object is not mutated by C's merge.
    const bAuth = { serverB: { token: 'b' } };
    const cAuth = { serverC: { token: 'c' } };
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);
    primaryConfig.userMCPAuthMap = undefined;

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const authById: Record<string, Record<string, Record<string, string>>> = {
      B: bAuth,
      C: cAuth,
    };

    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      const cfg = makeConfig(agent.id);
      cfg.userMCPAuthMap = authById[agent.id];
      return cfg;
    });

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    // B's own map must not have picked up C's entry.
    expect(bAuth).toEqual({ serverB: { token: 'b' } });
    expect(cAuth).toEqual({ serverC: { token: 'c' } });
    // The returned merged map should still contain both.
    expect(result.userMCPAuthMap).toEqual({
      serverB: { token: 'b' },
      serverC: { token: 'c' },
    });
  });

  it('does not mutate the caller-supplied primaryConfig.userMCPAuthMap', async () => {
    const primaryAuth = { serverA: { token: 'primary' } };
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    primaryConfig.userMCPAuthMap = primaryAuth;

    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      const cfg = makeConfig(agent.id);
      cfg.userMCPAuthMap = { serverB: { token: 'secondary' } };
      return cfg;
    });

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    // Caller's map is unchanged — only the returned merged map has the
    // sub-agent entries.
    expect(primaryConfig.userMCPAuthMap).toBe(primaryAuth);
    expect(primaryConfig.userMCPAuthMap).toEqual({ serverA: { token: 'primary' } });
    expect(result.userMCPAuthMap).toEqual({
      serverA: { token: 'primary' },
      serverB: { token: 'secondary' },
    });
    expect(result.userMCPAuthMap).not.toBe(primaryAuth);
  });

  it('keeps sub-agents that remain reachable via surviving edges', async () => {
    // Graph: A -> [B, C]; B is skipped, C is kept. C must remain because
    // A -> C survives filtering.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn(
      async ({ resourceId }: { resourceId: unknown }) => resourceId !== 'mongo-B',
    );

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.has('C')).toBe(true);
    expect(result.agentConfigs.has('B')).toBe(false);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].to).toBe('C');
  });

  it('drops edges whose `from` references a skipped agent (bidirectional graph)', async () => {
    // Orchestrator A with bidirectional handoffs A<->B. B is inaccessible,
    // so `A -> B` and `B -> A` must both be filtered — otherwise `B -> A`
    // leaks into createRun and triggers `Found edge ending at unknown node`.
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'B', to: 'A', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(false);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.edges).toHaveLength(0);
  });

  it('does not re-initialize agents that are already known (dedup)', async () => {
    const edges: GraphEdge[] = [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'B', to: 'A', edgeType: 'handoff' },
      { from: 'A', to: 'B', edgeType: 'handoff' },
    ];
    const primaryConfig = makeConfig('A', edges);

    const getAgent = jest.fn(async ({ id }: { id: string }) =>
      id === 'B' ? makeAgent('B', [{ from: 'B', to: 'A', edgeType: 'handoff' }]) : null,
    );
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    // B should be fetched once; A is the primary and is never re-fetched
    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(result.agentConfigs.size).toBe(1);
    expect(result.agentConfigs.has('B')).toBe(true);
    // Deduped edges: A->B and B->A (not the duplicate A->B)
    expect(result.edges).toHaveLength(2);
  });

  it('initializes a sibling referenced by another member of the same level once', async () => {
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);
    const agents: Record<string, Agent> = {
      B: makeAgent('B', [{ from: 'B', to: 'C', edgeType: 'handoff' }]),
      C: makeAgent('C'),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agents[id] ?? null);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(getAgent.mock.calls.map(([arg]) => arg.id).sort()).toEqual(['B', 'C']);
    expect([...result.agentConfigs.keys()]).toEqual(['B', 'C']);
  });

  it('initializes one connected agent at a time when concurrency.connectedAgentLoads is 1', async () => {
    let active = 0;
    let peak = 0;
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return makeConfig(agent.id);
    });
    const req = {
      user: { id: 'u1', role: 'USER' },
      config: { concurrency: { connectedAgentLoads: 1 } },
    } as unknown as ServerRequest;
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);

    await discoverConnectedAgents(
      {
        req,
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent: jest.fn(async ({ id }: { id: string }) => makeAgent(id)),
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(peak).toBe(1);
  });

  it('processes legacy agent_ids chain and adds sequential chain edges', async () => {
    const primaryConfig = makeConfig('A', []);

    const agentMap: Record<string, Agent> = {
      B: makeAgent('B', []),
      C: makeAgent('C', []),
    };
    const getAgent = jest.fn(async ({ id }: { id: string }) => agentMap[id] ?? null);
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        agent_ids: ['B', 'C'],
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.agentConfigs.size).toBe(2);
    expect(result.agentConfigs.has('B')).toBe(true);
    expect(result.agentConfigs.has('C')).toBe(true);
    // Sequential chain: A -> B -> C (2 direct edges)
    expect(result.edges).toHaveLength(2);
    expect(result.edges.every((e) => e.edgeType === 'direct')).toBe(true);
  });

  it('merges userMCPAuthMap across primary and sub-agents', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    primaryConfig.userMCPAuthMap = { serverA: { token: 'primary' } };

    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      const cfg = makeConfig(agent.id);
      cfg.userMCPAuthMap = { serverB: { token: 'secondary' } };
      return cfg;
    });

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(result.userMCPAuthMap).toEqual({
      serverA: { token: 'primary' },
      serverB: { token: 'secondary' },
    });
  });

  it('throws when a sub-agent model validation fails', async () => {
    mockValidateAgentModel.mockResolvedValueOnce({
      isValid: false,
      error: { message: 'bad model' },
    });

    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);

    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    const result = await discoverConnectedAgents(
      {
        req: makeReq(),
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    // Validation error is caught inside the BFS and the agent is skipped
    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.agentConfigs.has('B')).toBe(false);
  });

  it.each([
    ['expected MCP tools are unavailable', 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE', 503],
    ['CodeAPI resource recovery is required', ErrorTypes.RESOURCE_RECOVERY_REQUIRED, 409],
  ])('propagates a fatal handoff initialization error when %s', async (_case, code, statusCode) => {
    const toolError = Object.assign(new Error(_case), { code, statusCode });
    mockInitializeAgent.mockRejectedValueOnce(toolError);

    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);
    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn().mockResolvedValue(true);

    await expect(
      discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig,
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
        },
        {
          getAgent,
          checkPermission,
          reportViolation: jest.fn(),
          db: {} as never,
        },
      ),
    ).rejects.toBe(toolError);
  });

  it('propagates a fatal error without waiting for a blocked later sibling', async () => {
    const toolError = Object.assign(new Error('tools unavailable'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
      statusCode: 503,
    });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      if (agent.id === 'B') {
        throw toolError;
      }
      return new Promise<InitializedAgent>(() => undefined);
    });
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);

    await expect(
      discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig,
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
        },
        {
          getAgent: jest.fn(async ({ id }: { id: string }) => makeAgent(id)),
          checkPermission: jest.fn().mockResolvedValue(true),
          reportViolation: jest.fn(),
          db: {} as never,
        },
      ),
    ).rejects.toBe(toolError);
  });

  it('propagates a fatal error even when an earlier sibling is still pending', async () => {
    const toolError = Object.assign(new Error('tools unavailable'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
      statusCode: 503,
    });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      if (agent.id === 'C') {
        throw toolError;
      }
      return new Promise<InitializedAgent>(() => undefined);
    });
    const primaryConfig = makeConfig('A', [
      { from: 'A', to: 'B', edgeType: 'handoff' },
      { from: 'A', to: 'C', edgeType: 'handoff' },
    ]);

    await expect(
      discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig,
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
        },
        {
          getAgent: jest.fn(async ({ id }: { id: string }) => makeAgent(id)),
          checkPermission: jest.fn().mockResolvedValue(true),
          reportViolation: jest.fn(),
          db: {} as never,
        },
      ),
    ).rejects.toBe(toolError);
  });

  it.each([
    ['expected MCP tools are unavailable', 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE', 503],
    ['CodeAPI resource recovery is required', ErrorTypes.RESOURCE_RECOVERY_REQUIRED, 409],
  ])(
    'propagates a fatal legacy-chain initialization error when %s',
    async (_case, code, statusCode) => {
      const toolError = Object.assign(new Error(_case), { code, statusCode });
      mockInitializeAgent.mockRejectedValueOnce(toolError);

      const primaryConfig = makeConfig('A');
      const getAgent = jest.fn(async () => makeAgent('B', []));
      const checkPermission = jest.fn().mockResolvedValue(true);

      await expect(
        discoverConnectedAgents(
          {
            req: makeReq(),
            res: makeRes(),
            primaryConfig,
            agent_ids: ['B'],
            allowedProviders: new Set(),
            getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
            loadTools: jest.fn(),
          },
          {
            getAgent,
            checkPermission,
            reportViolation: jest.fn(),
            db: {} as never,
          },
        ),
      ).rejects.toBe(toolError);
    },
  );

  it.each([
    ['handoff', [{ from: 'A', to: 'B', edgeType: 'handoff' as const }], undefined],
    ['legacy chain', undefined, ['B']],
  ])('propagates owning-run cancellation during %s discovery', async (_case, edges, agentIds) => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          signal: controller.signal,
          primaryConfig: makeConfig('A', edges),
          agent_ids: agentIds,
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
        },
        {
          getAgent: jest.fn(async () => makeAgent('B', [])),
          checkPermission: jest.fn().mockResolvedValue(true),
          reportViolation: jest.fn(),
          db: {} as never,
        },
      ),
    ).rejects.toBe(controller.signal.reason);
  });

  it.each(['getAgent', 'checkPermission', 'validateAgentModel', 'initializeAgent'] as const)(
    'detaches promptly when cancellation occurs during %s',
    async (stage) => {
      const controller = new AbortController();
      const reason = new Error(`stopped during ${stage}`);
      let settlePending!: (value: unknown) => void;
      const pending = new Promise<unknown>((resolve) => {
        settlePending = resolve;
      });
      const getAgent = jest.fn(async () => makeAgent('B', []));
      const checkPermission = jest.fn().mockResolvedValue(true);

      if (stage === 'getAgent') {
        getAgent.mockReturnValueOnce(pending as Promise<Agent>);
      } else if (stage === 'checkPermission') {
        checkPermission.mockReturnValueOnce(pending as Promise<boolean>);
      } else if (stage === 'validateAgentModel') {
        mockValidateAgentModel.mockReturnValueOnce(pending as Promise<{ isValid: boolean }>);
      } else {
        mockInitializeAgent.mockReturnValueOnce(pending as Promise<InitializedAgent>);
      }

      const discovery = discoverConnectedAgents(
        {
          req: makeReq(),
          res: makeRes(),
          signal: controller.signal,
          primaryConfig: makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' as const }]),
          allowedProviders: new Set(),
          getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
          loadTools: jest.fn(),
        },
        {
          getAgent,
          checkPermission,
          reportViolation: jest.fn(),
          db: {} as never,
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort(reason);

      await expect(discovery).rejects.toBe(reason);
      if (stage === 'getAgent') {
        settlePending(makeAgent('B', []));
      } else if (stage === 'checkPermission') {
        settlePending(true);
      } else if (stage === 'validateAgentModel') {
        settlePending({ isValid: true });
      } else {
        settlePending(makeConfig('B'));
      }
    },
  );

  it('skips when request has no authenticated user', async () => {
    const primaryConfig = makeConfig('A', [{ from: 'A', to: 'B', edgeType: 'handoff' }]);

    const getAgent = jest.fn(async () => makeAgent('B', []));
    const checkPermission = jest.fn();

    const result = await discoverConnectedAgents(
      {
        req: { user: undefined } as unknown as ServerRequest,
        res: makeRes(),
        primaryConfig,
        allowedProviders: new Set(),
        getEndpointModels: async () => ({ openai: ['gpt-4o'] }),
        loadTools: jest.fn(),
      },
      {
        getAgent,
        checkPermission,
        reportViolation: jest.fn(),
        db: {} as never,
      },
    );

    expect(checkPermission).not.toHaveBeenCalled();
    expect(result.skippedAgentIds.has('B')).toBe(true);
    expect(result.edges).toHaveLength(0);
  });
});

describe('resolveSubagentGraphs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockValidateAgentModel.mockResolvedValue({ isValid: true });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) =>
      makeConfig(agent.id),
    );
  });

  const select = (signal = new AbortController().signal) =>
    ({ signal, executionId: 'call', parentRunId: 'parent' }) as SubagentResolveContext;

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
      const onAgentSkipped = jest.fn();
      const onAgentInitialized = jest.fn();
      const prepareSelectedAgent = jest.fn().mockResolvedValue(undefined);
      mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => ({
        ...makeConfig(agent.id),
        subagents: agent.subagents,
        userMCPAuthMap: { [agent.id]: { token: agent.id } },
      }));
      const auth = await resolveSubagentGraphs(directParams(root), {
        getAgent,
        checkPermission,
        onAgentSkipped,
        onAgentInitialized,
        prepareSelectedAgent,
        db: {} as never,
      });
      expect(root.subagents?.allowSelf).toBe(allowSelf);
      expect(root.lazySubagentConfigs?.map(({ id }) => id)).toEqual(['B', 'C']);
      const nested = root.lazySubagentConfigs![0].lazySubagentConfigs;
      expect(nested?.map(({ id }) => id)).toEqual(['C', 'leaf']);
      expect(nested?.[0].configId).toBe(root.lazySubagentConfigs![1].configId);
      expect(onAgentInitialized).not.toHaveBeenCalled();
      expect(mockInitializeAgent).not.toHaveBeenCalled();
      expect(onAgentSkipped.mock.calls.flat().sort()).toEqual(['denied', 'missing']);
      expect(getAgent).toHaveBeenCalledTimes(5);
      expect(checkPermission.mock.calls.map(([params]) => params)).toEqual(
        ['B', 'C', 'denied', 'leaf'].map((id) => ({
          userId: 'u1',
          role: 'USER',
          resourceType: ResourceType.REMOTE_AGENT,
          requiredPermission: PermissionBits.VIEW,
          resourceId: 'mongo-' + id,
        })),
      );
      const selected = await root.lazySubagentConfigs![0].resolve(select());
      expect(selected.lazySubagentConfigs).toBe(nested);
      expect(getAgent).toHaveBeenCalledTimes(6);
      expect(prepareSelectedAgent).toHaveBeenCalledWith(selected);
      expect(onAgentInitialized.mock.calls.map(([id]) => id)).toEqual(['B']);
      expect(auth).toEqual({ B: { token: 'B' } });
    },
  );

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
    const onAgentInitialized = jest.fn();
    await resolveSubagentGraphs(directParams(root), {
      getAgent: async ({ id }) => makeAgent(id),
      checkPermission: async () => true,
      onAgentInitialized,
      db: {} as never,
    });
    expect(mockInitializeAgent).not.toHaveBeenCalled();
    const [unavailable, healthy] = root.lazySubagentConfigs!;
    await expect(healthy.resolve(select())).resolves.toMatchObject({ id: 'healthy' });
    await expect(unavailable.resolve(select())).rejects.toBe(failure);
    expect(onAgentInitialized.mock.calls.map(([id]) => id)).toEqual(['healthy']);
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
      const onAgentInitialized = jest.fn();
      const failure = new Error(reason);
      const prepareSelectedAgent = jest.fn(async () => {
        if (reason === 'policy') throw failure;
      });
      await resolveSubagentGraphs(directParams(root), {
        getAgent,
        checkPermission,
        prepareSelectedAgent,
        onAgentInitialized,
        db: {} as never,
      });
      const cancellation = new AbortController();
      if (reason === 'revoked') checkPermission.mockResolvedValue(false);
      if (reason === 'edited')
        getAgent.mockResolvedValue({ ...makeAgent('child'), instructions: 'updated' });
      if (reason === 'cancelled') cancellation.abort(failure);
      const selected = root.lazySubagentConfigs![0].resolve(select(cancellation.signal));
      if (reason === 'policy' || reason === 'cancelled')
        await expect(selected).rejects.toBe(failure);
      else await expect(selected).rejects.toThrow('no longer available');
      expect(onAgentInitialized).not.toHaveBeenCalled();
      if (reason !== 'policy') expect(mockInitializeAgent).not.toHaveBeenCalled();
    },
  );

  it('bounds direct fan-out before queuing lookups', async () => {
    const ids = Array.from({ length: MAX_SUBAGENT_GRAPH_NODES + 1 }, (_, i) => String(i));
    const root = { ...makeConfig('root'), subagents: { enabled: true, agent_ids: ids } };
    const getAgent = jest.fn(async ({ id }) => makeAgent(id));
    await expect(
      resolveSubagentGraphs(directParams(root), {
        getAgent,
        checkPermission: async () => true,
        db: {} as never,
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
    await resolveSubagentGraphs(
      { ...directParams(root), rootConfigs: [root, handoff], skippedAgentIds: new Set(['denied']) },
      {
        getAgent,
        checkPermission: async () => true,
        db: {} as never,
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
      const history = {
        alwaysApplySkillPrimes: [],
        historicalToolNames: [],
        historicalMcpServerNames: [],
        skillAuthoringAvailable: false,
      };
      const discovering = resolveSubagentGraphs(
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
          checkPermission: async () => true,
          getLazyHistory: async ({ agent }) => {
            started.push(agent.id);
            await new Promise<void>((resolve) => pending.set(agent.id, resolve));
            return history;
          },
          db: {} as never,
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
    const checkPermission = jest.fn(async ({ resourceId }) => !revoked.has(resourceId));
    const onAgentInitialized = jest.fn();
    await resolveSubagentGraphs(
      { ...directParams(root), rootConfigs: [root, handoff] },
      {
        getAgent,
        checkPermission,
        onAgentInitialized,
        db: {} as never,
      },
    );
    const [relay] = root.lazySubagentConfigs!;
    for (let i = 0; i < 2; i++) {
      const selected = await relay.resolve(select());
      const members = selected.subagentGraphConfigs![0].memberConfigs;
      expect(members[0]).toBe(selected);
      expect(members[1]).toBe(root);
      expect(members[2]).toBe(handoff);
    }
    revoked.add('mongo-handoff');
    await expect(relay.resolve(select())).rejects.toThrow('no longer available');
    revoked.clear();
    getAgent.mockImplementation(async ({ id }) => ({
      ...makeAgent(id),
      ...(id === 'root' && { instructions: 'edited' }),
      ...(id === 'relay' && { subagents: { enabled: true, graphs: [team] } }),
    }));
    await expect(relay.resolve(select())).rejects.toThrow('no longer available');
    expect(mockInitializeAgent.mock.calls.every(([{ agent }]) => agent.id === 'relay')).toBe(true);
    expect(onAgentInitialized.mock.calls.map(([id]) => id)).toEqual(['relay', 'relay']);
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
    const onAgentInitialized = jest.fn();
    await resolveSubagentGraphs(directParams(root), {
      getAgent,
      checkPermission: async ({ resourceId }) => resourceId !== 'mongo-denied',
      onAgentInitialized,
      db: {} as never,
    });
    expect(getAgent.mock.calls.map(([query]) => query.id)).toEqual(['relay', 'denied', 'member']);
    expect(logger.warn).toHaveBeenCalledWith(
      '[resolveSubagentGraphs] Skipping incomplete graph subagent',
      {
        parentAgentId: 'relay',
        graphType: 'incomplete',
        expectedMemberCount: 2,
        resolvedMemberCount: 1,
      },
    );
    expect(onAgentInitialized).not.toHaveBeenCalled();
    expect(root.lazySubagentConfigs![0].subagentGraphMemberMetadata?.map(({ id }) => id)).toEqual([
      'relay',
      'member',
    ]);
    const relay = await root.lazySubagentConfigs![0].resolve(select());
    expect(
      relay.subagentGraphConfigs?.map(({ definition, memberConfigs }) => [
        definition.type,
        memberConfigs.map(({ id }) => id),
      ]),
    ).toEqual([['available', ['relay', 'member']]]);
    expect(onAgentInitialized.mock.calls.map(([id]) => id)).toEqual(['relay', 'member']);
    onAgentInitialized.mockClear();
    const failure = Object.assign(new Error('MCP unavailable'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
    });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) => {
      if (agent.id === 'member') throw failure;
      return makeConfig(agent.id);
    });
    await expect(root.lazySubagentConfigs![0].resolve(select())).rejects.toBe(failure);
    expect(onAgentInitialized).not.toHaveBeenCalled();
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
      resolveSubagentGraphs(directParams(root), {
        getAgent,
        checkPermission: async () => true,
        db: {} as never,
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
    const onAgentInitialized = jest.fn();
    const parent = new AbortController();
    const child = new AbortController();
    await resolveSubagentGraphs(
      { ...directParams(root), signal: parent.signal },
      {
        getAgent: async ({ id }) => makeAgent(id),
        checkPermission: async () => true,
        onAgentInitialized,
        db: {} as never,
      },
    );
    const resolving = root.lazySubagentConfigs![0].resolve(select(child.signal));
    await start.promise;
    const reason = new Error('parent cancelled during child initialization');
    parent.abort(reason);
    await expect(resolving).rejects.toBe(reason);
    finish.resolve(makeConfig('child'));
    expect(onAgentInitialized).not.toHaveBeenCalled();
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
      resolveSubagentGraphs(
        {
          req: makeReq(),
          res: makeRes(),
          primaryConfig: root,
          rootConfigs: [root],
          allowedProviders: new Set(),
          getEndpointModels: async () => ({}),
          loadTools: jest.fn(),
        },
        { getAgent, checkPermission: async () => true, db: {} as never },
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
      reportViolation: jest.fn(),
      db: {} as never,
    };
    const discovered = await discoverConnectedAgents(params, deps);
    const rootConfigs = [primaryConfig, ...discovered.agentConfigs.values()];
    await resolveSubagentGraphs({ ...params, rootConfigs }, deps);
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
    const onAgentInitialized = jest.fn();
    mockInitializeAgent.mockImplementationOnce(async ({ agent }: { agent: Agent }) => ({
      ...makeConfig(agent.id),
      userMCPAuthMap: { graph: { token: 'graph-token' } },
    }));

    const userMCPAuthMap = await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
        onAgentInitialized,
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
    expect(onAgentInitialized).toHaveBeenCalledWith('B', expect.anything(), expect.anything());
    expect(primaryConfig.subagentGraphConfigs).toEqual([
      expect.objectContaining({
        memberConfigs: [primaryConfig, expect.objectContaining({ id: 'B' })],
      }),
    ]);
    expect(userMCPAuthMap).toEqual({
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
      resolveSubagentGraphs(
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
          reportViolation: jest.fn(),
          db: {} as never,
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

    await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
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

    await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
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
    const onAgentInitialized = jest.fn();

    await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
        onAgentInitialized,
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(2);
    expect(mockInitializeAgent).toHaveBeenCalledTimes(1);
    expect(onAgentInitialized).toHaveBeenCalledTimes(1);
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
    const onAgentSkipped = jest.fn();

    await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
        onAgentSkipped,
      },
    );

    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(onAgentSkipped).toHaveBeenCalledTimes(1);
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

    await resolveSubagentGraphs(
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
        reportViolation: jest.fn(),
        db: {} as never,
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
    const refusal = new Error('The description is not allowed');
    const checkDescriptorContent = jest.fn(() => {
      throw refusal;
    });
    await expect(
      resolveSubagentGraphs(directParams(root), {
        getAgent: async ({ id }) => ({ ...makeAgent(id), description: 'Secret' }),
        checkPermission: async () => true,
        checkDescriptorContent,
        db: {} as never,
      }),
    ).rejects.toBe(refusal);
    expect(checkDescriptorContent).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Secret' }),
    );
  });

  it('lists a child without the team that has too many agents', async () => {
    const root: GraphSubagentHostConfig = {
      ...makeConfig('root'),
      subagents: { enabled: true, agent_ids: ['child'] },
    };
    await resolveSubagentGraphs(directParams(root), {
      getAgent: async ({ id }) => ({
        ...makeAgent(id),
        ...(id === 'child' && {
          subagents: { enabled: true, graphs: [savedTeam(numbered(MAX_SUBAGENT_GRAPH_NODES))] },
        }),
      }),
      checkPermission: async () => true,
      db: {} as never,
    });
    const [child] = root.lazySubagentConfigs!;
    expect(child.subagentGraphMemberMetadata).toEqual([]);
    expect((await child.resolve(select())).subagentGraphConfigs).toEqual([]);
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
    await resolveSubagentGraphs(
      { ...directParams(root), rootConfigs: [root, makeConfig('handoff')] },
      {
        getAgent: async ({ id }) => makeAgent(id),
        checkPermission: async () => true,
        db: {} as never,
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
    const params = directParams(root);
    const codeRouting = createRemoteSubagentCodeRouting(params, async () => config);
    const place = jest.spyOn(codeRouting, 'place');
    await resolveSubagentGraphs(params, {
      getAgent: async ({ id }) => ({
        ...makeAgent(id),
        ...(id === 'child' && { subagents: { enabled: true, graphs: [savedTeam(['member'])] } }),
      }),
      checkPermission: async () => true,
      codeRouting,
      db: {} as never,
    });
    const initialized = () => mockInitializeAgent.mock.calls.map(([{ agent }]) => agent.id);
    expect(initialized()).toEqual(['own']);
    expect(place).not.toHaveBeenCalled();

    const [child] = root.lazySubagentConfigs!;
    expect(child).not.toHaveProperty('learningAclId');
    for (const executionId of ['first', 'second']) {
      const context = { ...select(), executionId };
      await child.settle!(context, () => child.resolve(context));
    }
    expect(initialized()).toEqual(['own', 'child', 'member', 'child', 'member']);
    expect(place.mock.calls.map(([{ agent }]) => agent.id)).toEqual([
      'child',
      'member',
      'child',
      'member',
    ]);
  });
});

describe('model spec handoffs', () => {
  const targetId = modelSpecAgentId('specialist');
  const request = () =>
    ({
      ...makeReq(),
      config: {
        modelSpecs: {
          list: [
            {
              name: 'specialist',
              label: 'Specialist',
              handoff: true,
              preset: {
                endpoint: 'openAI',
                model: 'gpt-4o',
                promptPrefix: 'Specialist instructions',
              },
            },
          ],
        },
      },
    }) as ServerRequest;
  const params = () => ({
    req: request(),
    res: makeRes(),
    primaryConfig: makeConfig('parent', [
      { from: 'parent', to: targetId, edgeType: 'handoff' as const },
    ]),
    allowedProviders: new Set(['openAI']),
    getEndpointModels: async () => ({ openAI: ['gpt-4o'] }),
    loadTools: jest.fn(),
  });
  const deps = () => ({
    getAgent: jest.fn(),
    checkPermission: jest.fn(),
    reportViolation: jest.fn(),
    db: {} as never,
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockValidateAgentModel.mockResolvedValue({ isValid: true });
    mockInitializeAgent.mockImplementation(async ({ agent }: { agent: Agent }) =>
      makeConfig(agent.id),
    );
  });
  test('resolves an app handoff from effective config without a database agent or synthetic ACL', async () => {
    const dependencies = deps();
    const result = await discoverConnectedAgents(params(), dependencies);
    expect(result.agentConfigs.has(targetId)).toBe(true);
    expect(result.edges).toEqual([{ from: 'parent', to: targetId, edgeType: 'handoff' }]);
    expect(dependencies.getAgent).not.toHaveBeenCalled();
    expect(dependencies.checkPermission).not.toHaveBeenCalled();
    expect(mockInitializeAgent.mock.calls[0][0].agent.instructions).toBe('Specialist instructions');
  });
  test('resolves a preset skill allowlist only within the caller-accessible catalog', async () => {
    const options = params();
    const preset = options.req.config?.modelSpecs?.list?.[0];
    if (!preset) throw new Error('Missing test preset');
    preset.skills = ['allowed', 'inaccessible'];
    const skillId = new Types.ObjectId();
    const getSkillByName = jest.fn(async (name: string) =>
      name === 'allowed' ? { _id: skillId } : null,
    );
    const dependencies = { ...deps(), db: { getSkillByName } as never };
    await discoverConnectedAgents(
      { ...options, computeAccessibleSkillIds: () => [skillId] },
      dependencies,
    );
    expect(getSkillByName).toHaveBeenCalledWith('inaccessible', [skillId], {
      preferModelInvocable: true,
    });
    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        accessibleSkillIds: [skillId],
        agent: expect.objectContaining({ skills: [skillId.toString()] }),
      }),
      expect.anything(),
    );
  });
  test('initializes the target under its own spec, not the primary conversation one', async () => {
    const options = params();
    const preset = options.req.config?.modelSpecs?.list?.[0];
    if (!preset) throw new Error('Missing test preset');
    preset.vision = false;
    await discoverConnectedAgents(
      { ...options, endpointOption: { endpoint: EModelEndpoint.agents, spec: 'primary-spec' } },
      deps(),
    );
    expect(mockInitializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSpec: expect.objectContaining({ name: 'specialist', vision: false }),
      }),
      expect.anything(),
    );
  });
  test('does not turn app model spec visibility into remote-agent access', async () => {
    const dependencies = deps();
    const result = await discoverConnectedAgents(
      { ...params(), resourceType: ResourceType.REMOTE_AGENT },
      dependencies,
    );
    expect(result.agentConfigs.size).toBe(0);
    expect(result.edges).toEqual([]);
    expect(result.skippedAgentIds.has(targetId)).toBe(true);
    expect(mockInitializeAgent).not.toHaveBeenCalled();
  });
});
