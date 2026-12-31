import { Types } from 'mongoose';
import { Readable } from 'stream';
import { AgentCapabilities, MAX_SUBAGENT_GRAPH_NODES } from 'librechat-data-provider';
import type { AgentSubagentGraph, AgentSubagentsConfig } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { WorkspaceAttachmentToolContext } from '~/code/attachments';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { ChatSubagentRun, SubagentDeps } from './subagents';
import type { TurnScope } from '~/agents/scope';
import type { ServerRequest } from '~/types';
import { user, config, makeAgent, makeConfig } from './__tests__/helpers/agents';
import { reportSubagentResolutionFailure } from '~/agents/failures/subagent';
import { buildAgentInitialToolSessions } from '~/agents/codeFilesSession';
import { createSkillFilePrimer } from '~/agents/skillFiles';
import { createSubagentCodeRouting } from '~/code/targets';
import { createCodeApiUploadRegistry } from '~/utils/code';
import { makeStore } from './__tests__/helpers/host';
import { prepareSubagents } from './subagents';

const CHILD_ID = 'agent_child';
const enabled: AgentSubagentsConfig = { enabled: true, allowSelf: false, agent_ids: [CHILD_ID] };

function setup({
  capabilities = [AgentCapabilities.subagents, AgentCapabilities.tools],
  depth,
  canView = true,
  root = enabled,
  saved = {},
  handoffs = [],
  denied = new Set(),
  backgroundToolsAvailable = false,
}: {
  capabilities?: string[];
  depth?: number;
  canView?: boolean;
  root?: AgentSubagentsConfig;
  /** The subagents of each saved agent that has any. */
  saved?: Record<string, AgentSubagentsConfig>;
  handoffs?: string[];
  denied?: Set<string>;
  backgroundToolsAvailable?: boolean;
} = {}) {
  const req: TurnScope = { user, config, body: {} };
  const signal = new AbortController().signal;
  const primaryConfig: GraphSubagentHostConfig = makeConfig(makeAgent('agent_primary', root));
  const calls: string[] = [];
  const getAppConfig = async () => config;
  const run: ChatSubagentRun<WorkspaceAttachmentToolContext> = {
    req,
    signal,
    appConfig: config,
    capabilities: new Set(capabilities),
    requestBody: {},
    requestConversation: depth == null ? null : { subagentThread: { depth } },
    connected: {
      signal,
      primaryConfig,
      loadTools: undefined,
      conversationId: 'convo-1',
      allowedProviders: new Set(['openAI']),
    },
    access: {
      skillStates: {},
      memoryAvailable: false,
      codeEnvAvailable: false,
      fileSearchAvailable: false,
      defaultActiveOnShare: false,
      toolIntentsAvailable: false,
      visualsAvailable: false,
      backgroundToolsAvailable,
      accessibleSkillIds: [],
      editableSkillIds: [],
      pluginServers: [],
      skillCreateAllowed: false,
      ephemeralSkillsToggle: false,
      skillsCapabilityEnabled: false,
      statefulSessionsAvailable: false,
    },
    primaryConfig,
    agentConfigs: new Map(handoffs.map((id) => [id, makeConfig(makeAgent(id))])),
    agentToolContexts: new Map(),
    endpointTokenConfigByAgentId: new Map(),
    userMCPAuthMap: {},
    toolExecuteOptions: {},
    routing: createSubagentCodeRouting<WorkspaceAttachmentToolContext>({
      getAppConfig,
      getInheritedEnvironments: () => undefined,
      sharedRunFiles: false,
    }),
    primeAttachments: jest.fn(async () => undefined),
  };
  const deps: SubagentDeps<WorkspaceAttachmentToolContext> = {
    initializeAgent: jest.fn(async ({ agent }) => {
      calls.push(`initialize:${agent.id}`);
      return makeConfig(agent);
    }),
    validateAgentModel: jest.fn(async () => ({ isValid: true })),
    loadTools: jest.fn(() => undefined),
    loadAgentCopy: jest.fn(async ({ id }) => makeAgent(id, saved[id])),
    checkPermission: jest.fn(async ({ resourceId }) => {
      calls.push(`view:${resourceId}`);
      return canView && !denied.has(String(resourceId).replace('-doc', ''));
    }),
    getAppConfig,
    getAccessibleMcpServerNames: async () => [],
    buildAgentToolContext: () => ({}),
    createProvisionFilesCallback: () => async () => undefined,
    threadStore: makeStore(),
  };
  return { run, deps, primaryConfig, calls, signal };
}

const call = (
  { id, configId }: { id: string; configId: string },
  executionId = 'execution-1',
): SubagentResolveContext => ({
  descriptor: { type: id, name: id, description: '', configId },
  executionId,
  parentRunId: 'run-1',
  signal: new AbortController().signal,
});

const team = (ids: string[]): AgentSubagentGraph => ({
  type: 'team',
  name: 'Team',
  description: 'Work',
  agent_ids: ids,
  edges: [],
  entry_agent_id: ids[0],
  result_agent_id: ids[ids.length - 1],
});

const withTeam = (ids: string[]) => ({
  saved: { [CHILD_ID]: { enabled: true, allowSelf: false, graphs: [team(ids)] } },
});

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `agent_${index}`);

describe('prepareSubagents', () => {
  it('leaves an agent without subagents when the capability is off', async () => {
    const { run, deps, primaryConfig } = setup({ capabilities: [AgentCapabilities.tools] });

    const { subagentTasks } = await prepareSubagents(run, deps);

    expect(primaryConfig.subagents).toBeUndefined();
    expect(primaryConfig).toMatchObject({
      lazySubagentConfigs: undefined,
      subagentGraphConfigs: undefined,
    });
    expect(subagentTasks).toBeUndefined();
    expect(deps.loadAgentCopy).not.toHaveBeenCalled();
  });

  it('leaves a subagent thread at the depth limit without subagents', async () => {
    const { run, deps, primaryConfig } = setup({ depth: 1_000 });

    await prepareSubagents(run, deps);

    expect(primaryConfig.subagents).toBeUndefined();
    expect(deps.loadAgentCopy).not.toHaveBeenCalled();
  });

  it('lists a viewable child without initializing it, and initializes it when selected', async () => {
    const { run, deps, primaryConfig, calls } = setup();

    await prepareSubagents(run, deps);

    const [descriptor] = primaryConfig.lazySubagentConfigs ?? [];
    expect(descriptor).toMatchObject({ id: CHILD_ID });
    expect(descriptor.configId).toEqual(expect.stringContaining(`${CHILD_ID}:`));
    expect(deps.initializeAgent).not.toHaveBeenCalled();

    const callSignal = new AbortController().signal;
    const context: SubagentResolveContext = {
      descriptor: {
        type: CHILD_ID,
        name: CHILD_ID,
        description: '',
        configId: descriptor.configId,
      },
      executionId: 'execution-1',
      parentRunId: 'run-1',
      signal: callSignal,
    };
    const resolved = await descriptor.resolve(context);

    expect(resolved.id).toBe(CHILD_ID);
    expect(calls).toEqual([
      `view:${CHILD_ID}-doc`,
      `view:${CHILD_ID}-doc`,
      `initialize:${CHILD_ID}`,
    ]);
    expect(deps.validateAgentModel).toHaveBeenCalledWith(expect.objectContaining({ id: CHILD_ID }));
    expect(deps.loadTools).toHaveBeenCalledWith(callSignal);
    expect(deps.initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ signal: callSignal, conversationId: 'convo-1' }),
    );
  });

  it.each([
    [undefined, true],
    [false, false],
  ])(
    "gives a child the project's instructions as the first agent allows (%s)",
    async (allowed, useProjectInstructions) => {
      const { run, deps, primaryConfig } = setup();
      primaryConfig.allow_caller_instructions = allowed;
      await prepareSubagents(run, deps);

      const [descriptor] = primaryConfig.lazySubagentConfigs ?? [];
      await descriptor.resolve(call(descriptor));

      expect(deps.initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ useProjectInstructions }),
      );
    },
  );

  it('leaves out a child the user cannot view', async () => {
    const { run, deps, primaryConfig } = setup({ canView: false });

    await prepareSubagents(run, deps);

    expect(primaryConfig.lazySubagentConfigs).toEqual([]);
    expect(primaryConfig.subagentAgentConfigs).toEqual([]);
    expect(deps.initializeAgent).not.toHaveBeenCalled();
  });

  it('names the author and the ACL record of a listed child', async () => {
    const { run, deps, primaryConfig } = setup();

    await prepareSubagents(run, deps);

    expect(primaryConfig.lazySubagentConfigs?.[0]).toMatchObject({
      learningAclId: `${CHILD_ID}-doc`,
    });
    expect(primaryConfig.lazySubagentConfigs?.[0]).toHaveProperty('author');
  });

  it('fails the run when the team of a child has too many agents', async () => {
    const { run, deps } = setup(withTeam(numbered(MAX_SUBAGENT_GRAPH_NODES)));

    await expect(prepareSubagents(run, deps)).rejects.toThrow('unique agents');
  });

  it('counts a handoff agent that is also a child towards the limit', async () => {
    const ids = ['agent_handoff', ...numbered(MAX_SUBAGENT_GRAPH_NODES)];
    const { run, deps } = setup({
      handoffs: ['agent_handoff'],
      root: { enabled: true, allowSelf: false, agent_ids: ids },
    });

    await expect(prepareSubagents(run, deps)).rejects.toThrow('unique agents');
  });

  it('lists a child whose team has an unreadable member, and runs it without the team', async () => {
    const { run, deps, primaryConfig } = setup({
      ...withTeam(['agent_member', 'agent_denied']),
      denied: new Set(['agent_denied']),
    });

    await prepareSubagents(run, deps);

    const [child] = primaryConfig.lazySubagentConfigs ?? [];
    expect(child.subagentGraphMemberMetadata?.map(({ id }) => id)).toEqual(['agent_member']);
    const resolved = await child.resolve(call(child));
    expect(resolved.subagentGraphConfigs).toEqual([]);
  });

  it.each(['fails to load', 'changed', 'is no longer shared', 'changed and another lost access'])(
    'runs a child without its team when a member %s',
    async (reason) => {
      const denied = new Set<string>();
      const { run, deps, primaryConfig } = setup({
        ...withTeam(['agent_member', 'agent_second']),
        denied,
      });
      await prepareSubagents(run, deps);
      if (reason === 'fails to load') {
        jest.mocked(deps.initializeAgent).mockImplementation(async ({ agent }) => {
          if (agent.id === 'agent_member') throw new Error('The member did not load');
          return makeConfig(agent);
        });
      }
      if (reason.startsWith('changed')) {
        const load = jest.mocked(deps.loadAgentCopy).getMockImplementation();
        jest.mocked(deps.loadAgentCopy).mockImplementation(async (query) => {
          const agent = (await load?.(query)) ?? null;
          return agent && query.id === 'agent_member' ? { ...agent, instructions: 'New' } : agent;
        });
      }
      if (reason === 'is no longer shared') denied.add('agent_member');
      if (reason === 'changed and another lost access') denied.add('agent_second');

      const [child] = primaryConfig.lazySubagentConfigs ?? [];
      const resolved = await child.resolve(call(child));

      expect(resolved.id).toBe(CHILD_ID);
      expect(resolved.subagentGraphConfigs).toEqual([]);
      expect(Boolean(resolved.skippedEditedTeam)).toBe(reason.startsWith('changed'));
    },
  );

  it('reports an edit only while the selected child is still available to the caller', async () => {
    const denied = new Set<string>();
    const { run, deps, primaryConfig } = setup({ denied });
    await prepareSubagents(run, deps);
    const [child] = primaryConfig.lazySubagentConfigs ?? [];
    const select = () =>
      child.resolve(call(child)).catch((error) =>
        reportSubagentResolutionFailure(
          {
            phase: 'config',
            subagentType: CHILD_ID,
            aborted: false,
            type: 'Error',
            cause: 'unknown',
            message: 'Subagent error: Unable to initialize the selected subagent.',
          },
          error,
        ),
      );

    jest
      .mocked(deps.loadAgentCopy)
      .mockResolvedValue({ ...makeAgent(CHILD_ID), recursion_limit: 7 });
    expect(await select()).toBe('configuration_changed');
    denied.add(CHILD_ID);
    expect(await select()).toBe('agent_unavailable');
    denied.clear();
    jest.mocked(deps.loadAgentCopy).mockResolvedValue(null);
    expect(await select()).toBe('agent_unavailable');
  });

  it('sets up the team of a child once for all of its calls', async () => {
    const { run, deps, primaryConfig, calls } = setup(withTeam(['agent_member']));
    await prepareSubagents(run, deps);
    const [child] = primaryConfig.lazySubagentConfigs ?? [];

    for (const id of ['execution-1', 'execution-2']) {
      const context = call(child, id);
      const resolved = await child.settle?.(context, () => child.resolve(context));
      expect(resolved?.subagentGraphConfigs?.[0].memberConfigs.map((member) => member.id)).toEqual([
        'agent_member',
      ]);
    }

    expect(calls.filter((step) => step.startsWith('initialize'))).toEqual([
      `initialize:${CHILD_ID}`,
      'initialize:agent_member',
      `initialize:${CHILD_ID}`,
    ]);
  });

  it('chooses where the code of the main agent team runs, member by member', async () => {
    const { run, deps, primaryConfig } = setup({
      root: { enabled: true, allowSelf: false, graphs: [team(['agent_member'])] },
    });
    const place = jest.spyOn(run.routing, 'place');

    await prepareSubagents(run, deps);

    expect(primaryConfig.subagentGraphConfigs).toHaveLength(1);
    expect(place.mock.calls.map(([{ agent }]) => agent.id)).toEqual(['agent_member']);
  });

  it('puts the files of a selected child in place and adds its MCP sign-in to the run', async () => {
    const { run, deps, primaryConfig } = setup();
    jest.mocked(deps.initializeAgent).mockImplementation(async ({ agent }) => ({
      ...makeConfig(agent),
      userMCPAuthMap: { warehouse: { token: 'child' } },
    }));
    await prepareSubagents(run, deps);
    expect(run.userMCPAuthMap).toEqual({});

    const [child] = primaryConfig.lazySubagentConfigs ?? [];
    const resolved = await child.resolve(call(child));

    expect(run.primeAttachments).toHaveBeenCalledWith([resolved], expect.anything());
    expect(run.userMCPAuthMap).toEqual({ warehouse: { token: 'child' } });
    expect(run.agentToolContexts.has(CHILD_ID)).toBe(true);
  });

  it('uploads the files of an always-apply skill once, when a child that runs code starts', async () => {
    const { run, deps, primaryConfig } = setup({
      root: { ...enabled, agent_ids: [CHILD_ID, 'agent_twin', 'agent_talker'] },
    });
    const _id = new Types.ObjectId();
    const uploads: string[] = [];
    let outage = true;
    deps.primeSkillFiles = createSkillFilePrimer({
      req: { user, config } as ServerRequest,
      uploadRegistry: createCodeApiUploadRegistry(),
      /** A deployment skill's listing gives no version or file count. */
      getSkillByName: async (name) => ({ _id, name, body: 'Run it', version: 1, fileCount: 1 }),
      listSkillFiles: async () => {
        if (outage) throw new Error('database down');
        return [
          {
            relativePath: 'run.py',
            filename: 'run.py',
            filepath: '/run.py',
            source: 'local',
            bytes: 5,
          },
        ];
      },
      getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from('print') }),
      batchUploadCodeEnvFiles: async ({ id, files }) => {
        uploads.push(id);
        return {
          storage_session_id: 'session-1',
          files: files.map(({ filename }) => ({ fileId: `stored:${filename}`, filename })),
        };
      },
    });
    jest.mocked(deps.initializeAgent).mockImplementation(async ({ agent }) => ({
      ...makeConfig(agent),
      codeEnvAvailable: agent.id !== 'agent_talker',
      alwaysApplySkillPrimes: [{ _id, name: 'house-style', body: 'Run it' }],
    }));

    await prepareSubagents(run, deps);
    expect(uploads).toEqual([]);

    const children = primaryConfig.lazySubagentConfigs ?? [];
    /** A failed read is no empty list: the child does not start without its files. */
    await expect(children[0].resolve(call(children[0]))).rejects.toThrow('database down');
    outage = false;
    const resolved = await Promise.all(children.map((child) => child.resolve(call(child))));

    expect(uploads).toEqual([_id.toString()]);
    const started = resolved.map((agent) => {
      const session = buildAgentInitialToolSessions(agent, undefined)?.get('execute_code');
      return [agent.id, session?.files?.map(({ name }) => name)];
    });
    expect(started).toEqual([
      [CHILD_ID, ['skills/house-style/run.py']],
      ['agent_twin', ['skills/house-style/run.py']],
      ['agent_talker', undefined],
    ]);
  });

  it('reads four children at a time, whatever the configuration says', async () => {
    const { run, deps } = setup({
      root: { enabled: true, allowSelf: false, agent_ids: numbered(6) },
    });
    run.appConfig = { ...config, concurrency: { connectedAgentLoads: 2 } };
    const waiting: Array<() => void> = [];
    jest.mocked(deps.checkPermission).mockImplementation(async () => {
      await new Promise<void>((resolve) => waiting.push(resolve));
      return true;
    });

    const preparing = prepareSubagents(run, deps);
    await new Promise((resolve) => setImmediate(resolve));
    expect(waiting).toHaveLength(4);
    while (waiting.length) {
      waiting.splice(0).forEach((release) => release());
      await new Promise((resolve) => setImmediate(resolve));
    }
    await preparing;
    expect(deps.checkPermission).toHaveBeenCalledTimes(6);
  });

  it.each([true, false])(
    'offers background subagent tasks when background tools are %s',
    async (backgroundToolsAvailable) => {
      const { run, deps } = setup({ backgroundToolsAvailable });

      const { subagentTasks } = await prepareSubagents(run, deps);

      expect(subagentTasks != null).toBe(backgroundToolsAvailable);
      expect(run.toolExecuteOptions.subagentTasks).toBe(subagentTasks);
    },
  );

  it('forwards subagent actions when initializing a spawned subagent', async () => {
    const actions = ['api---example---com_action_sub-act'];
    const { run, deps } = setup({
      root: { enabled: true, allowSelf: false, agent_ids: ['sub-1'] },
    });
    (deps.loadAgentCopy as jest.Mock).mockResolvedValue({
      ...makeAgent('sub-1'),
      actions,
    });

    await prepareSubagents(run, deps);
    const descriptor = run.primaryConfig.lazySubagentConfigs?.[0];
    expect(descriptor).toBeDefined();
    await descriptor!.resolve(call(descriptor!));

    expect(deps.initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ id: 'sub-1', actions }),
      }),
    );
  });
});
