import { Tools, EModelEndpoint, AgentCapabilities } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { RemoteSubagentsDeps, RemoteSubagentsParams } from './discovery';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { InitializedAgent } from '~/agents/initialize';
import type { MCPManager } from '~/mcp/MCPManager';
import type { RunAccess } from '~/agents/prepare';
import type { ServerRequest } from '~/types';
import type { MCPLoadRequest } from './mcp';
import {
  getMCPLoad,
  endMCPLoad,
  PreflightError,
  noteMCPLoadFailure,
} from '~/agents/authority/readiness';
import { loadRunAudience, withOwnAccessCheck, OwnAccessRefusedError } from '~/agents/ownAccess';
import { createSubagentCodeRouting } from '~/code/targets';
import { setUpSubagents } from '~/agents/subagents/run';
import { createRemoteSubagentHost } from './discovery';
import { getMCPRequestContext } from '~/mcp/request';
import { resolveMCPStrict } from './mcp';

const missing = { server: 'warehouse', agentId: 'child', status: 'mcp_reauth_required' };

/** Selects a child whose own tool load, once the run started, went without the warehouse server. */
async function select(apiKeyMCPStrict: boolean, onMCPLoad?: jest.Mock) {
  const req = { user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict } as MCPLoadRequest &
    ServerRequest;
  await resolveMCPStrict(req, null, { getAgentApiKeyById: async () => null });
  const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
  noteMCPLoadFailure(context, missing.server, { reason: 'oauth_required' });
  endMCPLoad(context, missing.agentId, [{ server: missing.server, listed: false }]);

  const applyContextToAgent = jest.fn(async () => undefined);
  const host = createRemoteSubagentHost(
    {
      req,
      getRunContext: () => ({
        readMemories: async () => ({ contents: [] }),
        mcpManager: {} as MCPManager,
      }),
      onMCPLoad,
    } as Partial<RemoteSubagentsParams<object>> as RemoteSubagentsParams<object>,
    {} as RemoteSubagentsDeps<object>,
    {
      buildAgentScopedContext: async () => new Map(),
      applyContextToAgent,
    },
  );
  const selected = host.admitAgent!({ id: 'child' } as InitializedAgent);
  return { req, selected, applyContextToAgent };
}

describe('createRemoteSubagentHost', () => {
  it('refuses a child that went without an MCP server when the run is strict', async () => {
    const { req, selected, applyContextToAgent } = await select(true);
    await expect(selected).rejects.toBeInstanceOf(PreflightError);
    expect(applyContextToAgent).not.toHaveBeenCalled();
    expect(getMCPLoad(req)).toEqual([missing]);
  });

  it('runs the child of any other run, and tells the run which server it went without', async () => {
    const onMCPLoad = jest.fn();
    const { req, selected, applyContextToAgent } = await select(false, onMCPLoad);
    await selected;
    const skipped = [{ ...missing, skipped: true }];
    expect(applyContextToAgent).toHaveBeenCalledTimes(1);
    expect(onMCPLoad).toHaveBeenCalledWith(skipped);
    expect(getMCPLoad(req)).toEqual(skipped);
  });
});

describe('setUpSubagents code availability', () => {
  const originalVersion = process.env.CODE_ENVIRONMENT_DECISION_VERSION;

  beforeEach(() => {
    process.env.CODE_ENVIRONMENT_DECISION_VERSION = '2026-04-06';
  });

  afterEach(() => {
    if (originalVersion === undefined) delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
    else process.env.CODE_ENVIRONMENT_DECISION_VERSION = originalVersion;
  });

  const runSubagents = async ({
    child,
    appConfig,
    conversation,
    requestBody,
  }: {
    child: Partial<Agent>;
    appConfig: AppConfig;
    conversation?: Record<string, unknown>;
    requestBody?: Record<string, unknown>;
  }) => {
    const root: GraphSubagentHostConfig = {
      id: 'agent_parent',
      name: 'Parent',
      provider: 'openai',
      model: 'gpt-4o',
      tools: [],
      subagents: { enabled: true, agent_ids: ['agent_child'], allowSelf: false },
    } as unknown as GraphSubagentHostConfig;
    const req = {
      user: { id: 'user-1', role: 'USER' },
      config: appConfig,
      body: requestBody ?? {},
      resolvedConversation: conversation,
    } as unknown as ServerRequest;
    const sessions = appConfig.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions;
    const routing = createSubagentCodeRouting({
      allowEnvironmentSelection: sessions?.allowEnvironmentSelection,
      codeEnvironmentMode: requestBody?.codeEnvironmentMode as never,
      persistedSelections: conversation?.codeWorkspaces,
      requestedSelections: requestBody?.codeWorkspaces,
      environments: sessions?.environments,
      userId: 'user-1',
      conversationId: 'convo-1',
      getAppConfig: async () => appConfig,
    });
    await setUpSubagents(
      {
        req,
        appConfig,
        conversationId: 'convo-1',
        conversation: conversation as never,
        requestBody: (requestBody ?? {}) as never,
        signal: new AbortController().signal,
        endsWithRun: true,
        access: {
          accessibleSkillIds: [],
          editableSkillIds: [],
          skillStates: {},
          memoryAvailable: false,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        } as unknown as RunAccess,
        capabilities: new Set([
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
          AgentCapabilities.subagents,
        ]),
        rootConfigs: [root],
        userMCPAuthMap: {},
        agentToolContexts: new Map([[root.id, {}]]),
        routing,
        rules: {
          limit: 'loaded',
          strict: true,
          placeOwnTeams: false,
          lookups: 2,
        },
      },
      {
        loadAgent: async (id: string) =>
          id === 'agent_child'
            ? ({
                id: 'agent_child',
                _id: 'mongo-child',
                name: 'Child',
                description: 'Runs commands',
                provider: 'openai',
                model: 'gpt-4o',
                tools: [Tools.execute_code],
                stateful_code_sessions: true,
                stateful_code_environment: 'conversation',
                ...child,
              } as unknown as Agent)
            : null,
        canView: async () => true,
        getAppConfig: async () => appConfig,
        initializeAgent: async () => {
          throw new Error('Must not initialize during describe');
        },
        buildAgentToolContext: () => ({}),
        refuse: (id, reason) => new Error(`refused:${id}:${reason}`),
      },
    );
    return root.lazySubagentConfigs ?? [];
  };

  it('lists a subagent with an invalid attached machine as unavailable outside channels without failing the API run', async () => {
    const appConfig = {
      endpoints: {
        [EModelEndpoint.agents]: {
          capabilities: [
            AgentCapabilities.execute_code,
            AgentCapabilities.stateful_code_sessions,
            AgentCapabilities.subagents,
          ],
          statefulCodeSessions: {
            allowEnvironmentSelection: true,
            allowedEnvironments: ['user', 'agent-user', 'conversation'],
            environments: [
              {
                id: 'box-a',
                name: 'Box A',
                type: 'attached',
                owner: 'deployment',
                default: true,
                baseURL: 'http://127.0.0.1:1',
                workerId: 'w-a',
              },
            ],
          },
        },
      },
    } as unknown as AppConfig;

    const configs = await runSubagents({
      child: { code_environment_id: 'box-a', code_environment_ids: ['box-a', 'box-gone'] },
      appConfig,
      conversation: {
        conversationId: 'convo-1',
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [
          { environmentId: 'box-gone', workspaceId: 'ws-1', agentIds: ['agent_child'] },
        ],
      },
      requestBody: {
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [
          { environmentId: 'box-gone', workspaceId: 'ws-1', agentIds: ['agent_child'] },
        ],
      },
    });

    expect(configs).toHaveLength(1);
    expect(configs[0].description).toContain(
      'Unavailable in this conversation: The selected attached workspace is invalid.',
    );
  });

  it('still refuses a described subagent that requires personal access in a public channel run', async () => {
    const appConfig = {
      endpoints: {
        [EModelEndpoint.agents]: {
          capabilities: [
            AgentCapabilities.execute_code,
            AgentCapabilities.stateful_code_sessions,
            AgentCapabilities.subagents,
          ],
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            environments: [
              {
                id: 'managed',
                name: 'Managed',
                type: 'managed',
                owner: 'deployment',
                baseURL: 'http://127.0.0.1:1',
                default: true,
              },
            ],
          },
        },
      },
    } as unknown as AppConfig;

    await expect(
      new Promise<unknown>((resolve, reject) =>
        withOwnAccessCheck(
          { allow: async () => false, findAudience: async () => 'everyone' },
          () => {
            loadRunAudience()
              .then(() =>
                runSubagents({
                  child: { stateful_code_environment: 'user' },
                  appConfig,
                }),
              )
              .then(resolve, reject);
          },
        ),
      ),
    ).rejects.toBeInstanceOf(OwnAccessRefusedError);
  });
});
