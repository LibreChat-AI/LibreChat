import { Constants, ResourceType, PermissionBits, actionDelimiter } from 'librechat-data-provider';
import type {
  RestoredToolsAuthorization,
  RestoredServerConfig,
  RestoredActionRecord,
  PruneRestoredFiles,
} from './restore';
import type { AgentPictureStorage } from '~/storage/replaced';
import {
  createVersionRestore,
  authorizeAgentRestore,
  createActionOriginChecker,
  isActionsCapabilityEnabled,
  getAgentRestoreErrorStatus,
  resolveRestoredMCPServerNames,
} from './restore';
import {
  deleteActionForRequest,
  filterAttachedActions,
  legacyActionDomainEncode,
  loadAgentActionSets,
  loadAttachedAgentActions,
  planAgentActionUpdate,
} from '~/actions/update';
import { createAgentPictures } from '~/storage/replaced';
import { authorizeAgentTools } from './authorizeTools';
import { filterAdminTools } from '~/tools/filter';

const mcpTool = (serverName: string): string => `search${Constants.mcp_delimiter}${serverName}`;

describe('resolveRestoredMCPServerNames', () => {
  it('keeps names resolved during authorization', () => {
    expect(
      resolveRestoredMCPServerNames({
        tools: [mcpTool('docs')],
        existingTools: [],
        resolvedServerNames: new Set(['docs']),
        priorNames: [],
      }),
    ).toEqual(['docs']);
  });

  it('carries a prior name forward only while a tool the agent already had resolves to it', () => {
    expect(
      resolveRestoredMCPServerNames({
        tools: [mcpTool('docs'), 'web_search'],
        existingTools: [mcpTool('docs')],
        resolvedServerNames: [],
        priorNames: ['docs', 'detached'],
      }),
    ).toEqual(['docs']);
  });

  it('matches a prior raw name through its normalized tool-key form', () => {
    const tool = mcpTool('Connector__Company');
    expect(
      resolveRestoredMCPServerNames({
        tools: [tool],
        existingTools: [tool],
        resolvedServerNames: [],
        priorNames: ['Connector: Company'],
      }),
    ).toEqual(['Connector: Company']);
  });

  it('does not let a newly restored tool claim a prior name', () => {
    expect(
      resolveRestoredMCPServerNames({
        tools: [mcpTool('docs'), mcpTool('kept')],
        existingTools: [mcpTool('kept')],
        resolvedServerNames: ['kept'],
        priorNames: ['docs', 'kept'],
      }),
    ).toEqual(['kept']);
  });

  it('returns an empty index when no MCP tool is restored', () => {
    expect(
      resolveRestoredMCPServerNames({
        tools: ['web_search'],
        existingTools: [mcpTool('docs')],
        resolvedServerNames: [],
        priorNames: ['docs'],
      }),
    ).toEqual([]);
  });

  it('keeps the pre-restore index rather than deriving names when nothing resolves', () => {
    expect(
      resolveRestoredMCPServerNames({
        tools: [mcpTool('legacy')],
        existingTools: [mcpTool('legacy')],
        resolvedServerNames: [],
        priorNames: ['other'],
      }),
    ).toEqual(['other']);
  });

  it('ignores action tools that contain the MCP delimiter', () => {
    const actionTool = `sync${Constants.mcp_delimiter}state_action_api---example---com`;
    expect(
      resolveRestoredMCPServerNames({
        tools: [actionTool],
        existingTools: [],
        resolvedServerNames: [],
        priorNames: [],
      }),
    ).toEqual([]);
  });
});

describe('authorizeAgentRestore', () => {
  const noFiles = { userId: 'user-id', pruneFiles: async (): Promise<number> => 0 };
  const agentId = 'agent-object-id';
  const updatedAt = new Date('2026-11-05T00:00:00Z');
  const dbConfig = (serverName: string): RestoredServerConfig => ({
    source: 'user',
    dbId: `server-${serverName}`,
  });
  const noPermissions = (): Promise<Map<string, number>> => Promise.resolve(new Map());

  it('keeps admin-hidden tools from the selected version, including ones no longer on the agent', async () => {
    const config = { filteredTools: ['GoogleSearch.js', 'calculator', 'removed'] };
    const plan = await authorizeAgentRestore({
      ...noFiles,
      config,
      agent: { _id: agentId, tools: ['calculator'] },
      versionTools: ['google', 'removed', 'open_weather'],
      getPermissions: noPermissions,
      authorizeTools: (request) =>
        authorizeAgentTools(
          { ...request, userId: noFiles.userId, availableTools: { open_weather: {} } },
          { getAllServerConfigs: async () => ({}), canUseServers: async () => false },
        ),
    });
    expect(plan.tools).toEqual(['google', 'open_weather']);
    expect(filterAdminTools(plan.tools, config).allowed).toEqual(['open_weather']);
    expect(filterAdminTools(plan.tools, {}).allowed).toEqual(['google', 'open_weather']);
  });

  /** Approves every tool, routing each MCP tool through the restore gate. */
  const authorizeThroughGate =
    (configFor: (serverName: string) => RestoredServerConfig = dbConfig) =>
    async ({
      tools,
      resolvedServerNames,
      admitMCPTool,
    }: RestoredToolsAuthorization): Promise<string[]> => {
      const approved: string[] = [];
      for (const tool of tools) {
        if (!tool.includes(Constants.mcp_delimiter)) {
          approved.push(tool);
          continue;
        }
        const serverName = tool.split(Constants.mcp_delimiter).pop() as string;
        if (await admitMCPTool(tool, serverName, configFor(serverName))) {
          resolvedServerNames.add(serverName);
          approved.push(tool);
        }
      }
      return approved;
    };

  it('does not restore an ambiguous Action as an MCP tool using the owner’s server access', async () => {
    const versionActions = ['x_mcp_private_action_savedActionId'];
    const getPermissions = jest.fn(async () => new Map([['server-private', PermissionBits.VIEW]]));
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], mcpServerNames: [], mcpServerGrants: [] },
      versionActions,
      versionTools: ['lookup_action_x_mcp_private'],
      authorizeTools: authorizeThroughGate(),
      getPermissions,
    });
    expect(plan).toMatchObject({ tools: [], mcpServerNames: [], mcpServerGrants: [] });
    expect(getPermissions).not.toHaveBeenCalled();
  });

  it('keeps a real MCP tool whose operation name contains the Action delimiter', async () => {
    const tool = 'lookup_action_unrelated_mcp_private';
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], mcpServerNames: [], mcpServerGrants: [] },
      versionActions: ['x_mcp_private_action_savedActionId'],
      versionTools: [tool],
      authorizeTools: authorizeThroughGate(),
      getPermissions: async () => new Map([['server-private', PermissionBits.VIEW]]),
    });
    expect(plan).toMatchObject({ tools: [tool], mcpServerNames: ['private'] });
  });

  it('pins the restore to the revision it read and skips authorization with no tools', async () => {
    const authorizeTools = jest.fn();
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: undefined,
      authorizeTools,
      getPermissions: jest.fn(),
    });
    expect(plan).toEqual({ expectedUpdatedAt: updatedAt });
    expect(authorizeTools).not.toHaveBeenCalled();
  });

  it('restores an explicit empty set when the snapshot array holds no valid tools', async () => {
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [mcpTool('docs')], mcpServerNames: ['docs'], updatedAt },
      versionTools: [42, null, { name: 'tool' }],
      authorizeTools: jest.fn(),
      getPermissions: jest.fn(),
    });
    expect(plan).toEqual({
      expectedUpdatedAt: updatedAt,
      tools: [],
      mcpServerNames: [],
      mcpServerGrants: [],
    });
  });

  it('passes the current tools as existing, not the restored ones', async () => {
    const authorizeTools = jest.fn().mockResolvedValue(['web_search']);
    await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: ['web_search'], updatedAt },
      versionTools: ['web_search', mcpTool('docs')],
      authorizeTools,
      getPermissions: jest.fn(),
    });
    expect(authorizeTools).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ['web_search', mcpTool('docs')],
        existingTools: ['web_search'],
      }),
    );
  });

  it('rejects a new tool the user reaches only through an agent', async () => {
    const getPermissions = jest.fn(
      async (resourceType: ResourceType, ids: Array<{ toString(): string }>) =>
        resourceType === ResourceType.AGENT
          ? new Map(ids.map((id) => [id.toString(), PermissionBits.VIEW]))
          : new Map<string, number>(),
    );
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], mcpServerNames: ['docs'], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions,
    });
    expect(getPermissions).toHaveBeenCalledWith(ResourceType.MCPSERVER, ['server-docs']);
    expect(plan.tools).toEqual([]);
    expect(plan.mcpServerNames).toEqual([]);
  });

  it('admits a new tool on a live direct server grant', async () => {
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions: async (resourceType) =>
        resourceType === ResourceType.MCPSERVER
          ? new Map([['server-docs', PermissionBits.VIEW]])
          : new Map(),
    });
    expect(plan.tools).toEqual([mcpTool('docs')]);
  });

  it('rejects a new tool when no live grant remains, whatever the registry cached', async () => {
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions: noPermissions,
    });
    expect(plan.tools).toEqual([]);
  });

  it('keeps a current tool but needs direct access for another from the same server', async () => {
    const fetchTool = `fetch${Constants.mcp_delimiter}docs`;
    const restore = (getPermissions: () => Promise<Map<string, number>>) =>
      authorizeAgentRestore({
        ...noFiles,
        agent: { _id: agentId, tools: [mcpTool('docs')], mcpServerNames: ['docs'], updatedAt },
        versionTools: [mcpTool('docs'), fetchTool],
        authorizeTools: authorizeThroughGate(),
        getPermissions,
      });
    expect(await restore(noPermissions)).toMatchObject({
      tools: [mcpTool('docs')],
      mcpServerNames: ['docs'],
    });
    const direct = await restore(async () => new Map([['server-docs', PermissionBits.VIEW]]));
    expect(direct.tools).toEqual([mcpTool('docs'), fetchTool]);
  });

  it('does not treat a stale index entry as a server the agent still uses', async () => {
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: ['web_search'], mcpServerNames: ['docs'], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions: noPermissions,
    });
    expect(plan.tools).toEqual([]);
  });

  it('looks up each server once however many of its tools are restored', async () => {
    const getPermissions = jest.fn(async () => new Map([['server-docs', PermissionBits.VIEW]]));
    await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: [
        mcpTool('docs'),
        `fetch${Constants.mcp_delimiter}docs`,
        `list${Constants.mcp_delimiter}docs`,
      ],
      authorizeTools: authorizeThroughGate(),
      getPermissions,
    });
    expect(getPermissions).toHaveBeenCalledTimes(1);
  });

  it('admits operator-managed servers without a database lookup', async () => {
    const getPermissions = jest.fn();
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: [mcpTool('yamlServer')],
      authorizeTools: authorizeThroughGate(() => ({ source: 'yaml' })),
      getPermissions,
    });
    expect(getPermissions).not.toHaveBeenCalled();
    expect(plan.tools).toEqual([mcpTool('yamlServer')]);
  });

  it('rechecks a legacy cached DB config that carries a dbId but no source', async () => {
    const getPermissions = jest.fn(noPermissions);
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(() => ({ dbId: 'server-docs' })),
      getPermissions,
    });
    expect(getPermissions).toHaveBeenCalledWith(ResourceType.MCPSERVER, ['server-docs']);
    expect(plan.tools).toEqual([]);
  });

  it('rechecks a tool the agent holds without an index entry for its server', async () => {
    const getPermissions = jest.fn(noPermissions);
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [mcpTool('docs')], mcpServerNames: [], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions,
    });
    expect(getPermissions).toHaveBeenCalledWith(ResourceType.MCPSERVER, ['server-docs']);
    expect(plan.tools).toEqual([]);
    expect(plan.mcpServerNames).toEqual([]);
  });

  it('keeps an indexed tool the agent already has without a further lookup', async () => {
    const getPermissions = jest.fn();
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, tools: [mcpTool('docs')], mcpServerNames: ['docs'], updatedAt },
      versionTools: [mcpTool('docs')],
      authorizeTools: authorizeThroughGate(),
      getPermissions,
    });
    expect(getPermissions).not.toHaveBeenCalled();
    expect(plan.tools).toEqual([mcpTool('docs')]);
    expect(plan.mcpServerNames).toEqual(['docs']);
  });

  const dropping =
    (...ids: string[]): PruneRestoredFiles =>
    async ({ tool_resources }) => {
      const resource = tool_resources.file_search;
      const before = resource?.file_ids?.length ?? 0;
      if (resource) resource.file_ids = resource.file_ids?.filter((id) => !ids.includes(id));
      return before - (resource?.file_ids?.length ?? 0);
    };

  it('hands the restore the cleaned file lists without touching the snapshot', async () => {
    const versionToolResources = { file_search: { file_ids: ['mine', 'theirs'] } };
    const plan = await authorizeAgentRestore({
      agent: { _id: agentId, updatedAt },
      versionTools: [],
      versionToolResources,
      userId: 'user-id',
      pruneFiles: dropping('theirs'),
      authorizeTools: jest.fn(),
      getPermissions: jest.fn(),
    });
    expect(plan.tool_resources).toEqual({ file_search: { file_ids: ['mine'] } });
    expect(versionToolResources.file_search.file_ids).toEqual(['mine', 'theirs']);
  });

  it('cleans the current file lists when the snapshot recorded none', async () => {
    const plan = await authorizeAgentRestore({
      agent: {
        _id: agentId,
        updatedAt,
        tool_resources: { file_search: { file_ids: ['kept', 'deleted'] } },
      },
      versionTools: [],
      userId: 'user-id',
      pruneFiles: dropping('deleted'),
      authorizeTools: jest.fn(),
      getPermissions: jest.fn(),
    });
    expect(plan.tool_resources).toEqual({ file_search: { file_ids: ['kept'] } });
  });

  it('leaves the file lists to the restore when nothing has to change', async () => {
    const plan = await authorizeAgentRestore({
      ...noFiles,
      agent: { _id: agentId, updatedAt },
      versionTools: [],
      versionToolResources: { file_search: { file_ids: ['mine'] } },
      authorizeTools: jest.fn(),
      getPermissions: jest.fn(),
    });
    expect(plan.tool_resources).toBeUndefined();
  });

  describe('action restoration and authorization', () => {
    const makeSpec = (opName: string, domain = 'api.example.com'): string =>
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        servers: [{ url: `https://${domain}` }],
        paths: {
          '/run': {
            get: { operationId: opName, responses: { '200': { description: 'ok' } } },
          },
        },
      });

    const passthroughTools = async ({ tools }: RestoredToolsAuthorization): Promise<string[]> =>
      tools;

    it('prunes a deleted action and its tools while keeping a surviving sibling on the same domain', async () => {
      const encoded = legacyActionDomainEncode('api.example.com');
      const kept: RestoredActionRecord = {
        action_id: 'kept-id',
        agent_id: 'agent-1',
        user: 'owner-1',
        metadata: { domain: 'api.example.com', raw_spec: makeSpec('listItems') },
      };
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [
          `${encoded}${actionDelimiter}deleted-id`,
          `${encoded}${actionDelimiter}kept-id`,
        ],
        versionTools: [
          'web_search',
          `deleteMe${actionDelimiter}${encoded}`,
          `listItems${actionDelimiter}${encoded}`,
        ],
        storedActions: [kept],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`${encoded}${actionDelimiter}kept-id`]);
      expect(plan.tools).toEqual(['web_search', `listItems${actionDelimiter}${encoded}`]);
    });

    it('conservatively drops ambiguous domain tools when a surviving action without raw_spec shares a domain with a deleted sibling', async () => {
      const encoded = legacyActionDomainEncode('api.example.com');
      const legacyWithoutSpec: RestoredActionRecord = {
        action_id: 'legacy-id',
        agent_id: 'agent-1',
        user: 'owner-1',
        metadata: { domain: 'api.example.com' },
      };
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [
          `${encoded}${actionDelimiter}deleted-id`,
          `${encoded}${actionDelimiter}legacy-id`,
        ],
        versionTools: [
          `deletedOp${actionDelimiter}${encoded}`,
          `legacyOp${actionDelimiter}${encoded}`,
        ],
        storedActions: [legacyWithoutSpec],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`${encoded}${actionDelimiter}legacy-id`]);
      expect(plan.tools).toEqual([]);
    });

    it('reconciles a domain change without enabling operations absent from the snapshot and remaps tool_options', async () => {
      const v1Encoded = legacyActionDomainEncode('v1.test');
      const v2Encoded = legacyActionDomainEncode('v2.test');
      const multiOpSpec = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        servers: [{ url: 'https://v2.test' }],
        paths: {
          '/get': { get: { operationId: 'getItem', responses: { '200': { description: 'ok' } } } },
          '/del': {
            delete: { operationId: 'deleteItem', responses: { '200': { description: 'ok' } } },
          },
        },
      });
      const edited: RestoredActionRecord = {
        action_id: 'act-1',
        agent_id: 'agent-1',
        user: 'owner-1',
        metadata: {
          domain: 'v2.test',
          raw_spec: multiOpSpec,
        },
      };
      const oldTool = `getItem${actionDelimiter}${v1Encoded}`;
      const newTool = `getItem${actionDelimiter}${v2Encoded}`;
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [`${v1Encoded}${actionDelimiter}act-1`],
        versionTools: [oldTool, `removedOp${actionDelimiter}${v1Encoded}`, 'web_search'],
        versionToolOptions: {
          [oldTool]: { allowed_callers: ['code_execution'], defer_loading: true },
        },
        storedActions: [edited],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`${v2Encoded}${actionDelimiter}act-1`]);
      expect(plan.tools).toEqual(['web_search', newTool]);
      expect(plan.tool_options).toEqual({
        [newTool]: { allowed_callers: ['code_execution'], defer_loading: true },
      });
    });

    it('preserves raw-domain action refs created by duplicateAgent without rewriting them', async () => {
      const encoded = legacyActionDomainEncode('api.example.com');
      const duplicated: RestoredActionRecord = {
        action_id: 'dup-1',
        agent_id: 'agent-dup',
        user: 'owner-1',
        metadata: { domain: 'api.example.com', raw_spec: makeSpec('ping') },
      };
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-dup', tools: [], actions: [], updatedAt },
        versionActions: [`api.example.com${actionDelimiter}dup-1`],
        versionTools: [`ping${actionDelimiter}${encoded}`],
        storedActions: [duplicated],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`api.example.com${actionDelimiter}dup-1`]);
      expect(plan.tools).toEqual([`ping${actionDelimiter}${encoded}`]);
    });

    it('prunes actions belonging to another agent and detached actions not owned by the restoring editor', async () => {
      const apiEncoded = legacyActionDomainEncode('api.test');
      const secretEncoded = legacyActionDomainEncode('sec.test');
      const sharedEncoded = legacyActionDomainEncode('shr.test');
      const foreignAgentAction: RestoredActionRecord = {
        action_id: 'foreign-id',
        agent_id: 'agent-other',
        user: 'editor-1',
        metadata: { domain: 'api.test', raw_spec: makeSpec('foreignOp', 'api.test') },
      };
      const detachedOwnerAction: RestoredActionRecord = {
        action_id: 'owner-detached',
        agent_id: 'agent-1',
        user: { toString: () => 'owner-1' },
        metadata: {
          domain: 'sec.test',
          raw_spec: makeSpec('secretOp', 'sec.test'),
        },
      };
      const attachedOwnerAction: RestoredActionRecord = {
        action_id: 'owner-attached',
        agent_id: 'agent-1',
        user: { toString: () => 'owner-1' },
        metadata: {
          domain: 'shr.test',
          raw_spec: makeSpec('sharedOp', 'shr.test'),
        },
      };

      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'editor-1',
        agent: {
          _id: agentId,
          id: 'agent-1',
          tools: [`sharedOp${actionDelimiter}${sharedEncoded}`],
          actions: [`${sharedEncoded}${actionDelimiter}owner-attached`],
          updatedAt,
        },
        versionActions: [
          `${apiEncoded}${actionDelimiter}foreign-id`,
          `${secretEncoded}${actionDelimiter}owner-detached`,
          `${sharedEncoded}${actionDelimiter}owner-attached`,
        ],
        versionTools: [
          `foreignOp${actionDelimiter}${apiEncoded}`,
          `secretOp${actionDelimiter}${secretEncoded}`,
          `sharedOp${actionDelimiter}${sharedEncoded}`,
        ],
        storedActions: [foreignAgentAction, detachedOwnerAction, attachedOwnerAction],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`${sharedEncoded}${actionDelimiter}owner-attached`]);
      expect(plan.tools).toEqual([`sharedOp${actionDelimiter}${sharedEncoded}`]);
    });

    it('enforces actions capability and origin allowlist policies when reattaching detached actions while keeping already-attached actions', async () => {
      const encoded = legacyActionDomainEncode('blocked.example.com');
      const action: RestoredActionRecord = {
        action_id: 'act-1',
        agent_id: 'agent-1',
        user: 'owner-1',
        metadata: {
          domain: 'blocked.example.com',
          raw_spec: makeSpec('ping', 'blocked.example.com'),
        },
      };

      expect(isActionsCapabilityEnabled(undefined)).toBe(true);
      expect(isActionsCapabilityEnabled({ endpoints: { agents: { capabilities: [] } } })).toBe(
        false,
      );

      const disabledPlan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [`${encoded}${actionDelimiter}act-1`],
        versionTools: [`ping${actionDelimiter}${encoded}`],
        storedActions: [action],
        actionsEnabled: false,
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });
      expect(disabledPlan.actions).toEqual([]);
      expect(disabledPlan.tools).toEqual([]);

      const checker = createActionOriginChecker({
        actions: { allowedDomains: ['allowed.example.com'] },
      });
      const blockedPlan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [`${encoded}${actionDelimiter}act-1`],
        versionTools: [`ping${actionDelimiter}${encoded}`],
        storedActions: [action],
        isActionOriginAllowed: checker,
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });
      expect(blockedPlan.actions).toEqual([]);
      expect(blockedPlan.tools).toEqual([]);

      const keptAttachedPlan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: {
          _id: agentId,
          id: 'agent-1',
          tools: [`ping${actionDelimiter}${encoded}`],
          actions: [`${encoded}${actionDelimiter}act-1`],
          updatedAt,
        },
        versionActions: [`${encoded}${actionDelimiter}act-1`],
        versionTools: [`ping${actionDelimiter}${encoded}`],
        storedActions: [action],
        actionsEnabled: false,
        isActionOriginAllowed: checker,
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });
      expect(keptAttachedPlan.actions).toEqual([`${encoded}${actionDelimiter}act-1`]);
      expect(keptAttachedPlan.tools).toEqual([`ping${actionDelimiter}${encoded}`]);
    });

    it('strips stray action tools when restoring a snapshot with no actions field', async () => {
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: {
          _id: agentId,
          id: 'agent-1',
          tools: [`stale${actionDelimiter}api---example---com`, 'web_search'],
          actions: [`api---example---com${actionDelimiter}act-1`],
          updatedAt,
        },
        versionTools: undefined,
        versionActions: undefined,
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toBeUndefined();
      expect(plan.tools).toEqual(['web_search']);
    });

    it('preserves action tools whose operationId contains the action delimiter', async () => {
      const encoded = legacyActionDomainEncode('ops.example.com');
      const opWithDelimiter = `get${actionDelimiter}status`;
      const toolName = `${opWithDelimiter}${actionDelimiter}${encoded}`;
      const action: RestoredActionRecord = {
        action_id: 'act-delim',
        agent_id: 'agent-1',
        user: 'owner-1',
        metadata: {
          domain: 'ops.example.com',
          raw_spec: makeSpec(opWithDelimiter, 'ops.example.com'),
        },
      };

      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: { _id: agentId, id: 'agent-1', tools: [], actions: [], updatedAt },
        versionActions: [`${encoded}${actionDelimiter}act-delim`],
        versionTools: [toolName],
        storedActions: [action],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([`${encoded}${actionDelimiter}act-delim`]);
      expect(plan.tools).toEqual([toolName]);
    });

    it('filterAttachedActions returns attached actions and preserves legacy tool-matched actions', () => {
      const legacyEncoded = legacyActionDomainEncode('api.weather.com');
      const filtered = filterAttachedActions(
        [
          {
            id: 'agent-a',
            actions: [`api---example---com${actionDelimiter}act-1`],
            tools: [`ping${actionDelimiter}api---example---com`],
          },
          { id: 'agent-b', tools: [] },
          {
            id: 'agent-legacy',
            actions: undefined,
            tools: [`getWeather${actionDelimiter}${legacyEncoded}`],
          },
        ],
        [
          { agent_id: 'agent-a', action_id: 'act-1', metadata: { domain: 'api.example.com' } },
          {
            agent_id: 'agent-a',
            action_id: 'act-detached',
            metadata: { domain: 'api.example.com' },
          },
          {
            agent_id: 'agent-b',
            action_id: 'act-b-detached',
            metadata: { domain: 'api.example.com' },
          },
          {
            agent_id: 'agent-legacy',
            action_id: 'act-legacy',
            metadata: { domain: 'api.weather.com' },
          },
          {
            agent_id: 'agent-legacy',
            action_id: 'act-legacy-unrelated',
            metadata: { domain: 'other.example.com' },
          },
        ],
      );
      expect(filtered).toEqual([
        { agent_id: 'agent-a', action_id: 'act-1', metadata: { domain: 'api.example.com' } },
        {
          agent_id: 'agent-legacy',
          action_id: 'act-legacy',
          metadata: { domain: 'api.weather.com' },
        },
      ]);
    });

    it('loadAgentActionSets excludes detached same-domain actions while preserving older agents without actions refs', async () => {
      const domEncoded = legacyActionDomainEncode('api.example.com');
      const attachedAction = {
        action_id: 'act-attached',
        metadata: { domain: 'api.example.com' },
      };
      const detachedAction = {
        action_id: 'act-detached',
        metadata: { domain: 'api.example.com' },
      };
      const loadActionSets = jest.fn(async (query: { agentId: string; actionId?: string[] }) => {
        if (query.actionId) {
          return [attachedAction, detachedAction].filter((a) =>
            query.actionId?.includes(a.action_id),
          );
        }
        return [attachedAction, detachedAction];
      });

      // Attached + detached on same domain: queries only attached actionId
      const attachedOnly = await loadAgentActionSets(
        {
          id: 'agent-1',
          actions: [`${domEncoded}${actionDelimiter}act-attached`],
          tools: [`ping${actionDelimiter}${domEncoded}`],
        },
        loadActionSets,
      );
      expect(loadActionSets).toHaveBeenCalledWith({
        agentId: 'agent-1',
        actionId: ['act-attached'],
      });
      expect(attachedOnly).toEqual([attachedAction]);

      // Restored v0 (no actions and no action tools): returns [] without querying
      loadActionSets.mockClear();
      const restoredV0 = await loadAgentActionSets(
        { id: 'agent-1', actions: undefined, tools: [] },
        loadActionSets,
      );
      expect(restoredV0).toEqual([]);
      expect(loadActionSets).not.toHaveBeenCalled();

      // Older agent whose actions field is missing while tools still names an existing Action
      const weatherEncoded = legacyActionDomainEncode('api.weather.com');
      const weatherAction = { action_id: 'act-weather', metadata: { domain: 'api.weather.com' } };
      const unrelatedAction = { action_id: 'act-other', metadata: { domain: 'other.example.com' } };
      const legacyLoader = jest.fn(async () => [weatherAction, unrelatedAction]);
      const legacyLoaded = await loadAgentActionSets(
        {
          id: 'agent-legacy',
          actions: undefined,
          tools: [`getWeather${actionDelimiter}${weatherEncoded}`],
        },
        legacyLoader,
      );
      expect(legacyLoader).toHaveBeenCalledWith({ agentId: 'agent-legacy' });
      expect(legacyLoaded).toEqual([weatherAction]);
    });

    it('does not leak detached HTTPS actions when an attached HTTPS action still has a legacy aHR0cHM6Ly tool name', async () => {
      const legacyHttpsKey = legacyActionDomainEncode('https://api.example.com');
      expect(legacyHttpsKey).toBe(legacyActionDomainEncode('https://secret.other.com'));
      const currentEncoded = Buffer.from('api.example.com').toString('base64').substring(0, 10);
      const attachedAction = {
        agent_id: 'agent-https',
        action_id: 'act-attached',
        metadata: {
          domain: 'https://api.example.com',
          raw_spec: makeSpec('ping', 'https://api.example.com'),
        },
      };
      const detachedAction = {
        agent_id: 'agent-https',
        action_id: 'act-detached',
        metadata: {
          domain: 'https://secret.other.com',
          raw_spec: makeSpec('ping', 'https://secret.other.com'),
        },
      };
      const agentWithLegacyTool = {
        id: 'agent-https',
        actions: [`${currentEncoded}${actionDelimiter}act-attached`],
        tools: [`ping${actionDelimiter}${legacyHttpsKey}`],
      };

      const loadActionSets = jest.fn(async (query: { agentId: string; actionId?: string[] }) =>
        query.actionId
          ? [attachedAction, detachedAction].filter((a) => query.actionId?.includes(a.action_id))
          : [attachedAction, detachedAction],
      );
      const loaded = await loadAgentActionSets(agentWithLegacyTool, loadActionSets);
      expect(loaded).toEqual([attachedAction]);
      expect(loadActionSets).toHaveBeenCalledWith({
        agentId: 'agent-https',
        actionId: ['act-attached'],
      });

      const listed = filterAttachedActions([agentWithLegacyTool], [attachedAction, detachedAction]);
      expect(listed).toEqual([attachedAction]);
    });

    it('matches normalized underscore short-domain tool names at execution without extra lookup', async () => {
      const shortAction = {
        action_id: 'act-short',
        metadata: { domain: 'wttr.in', raw_spec: makeSpec('get', 'wttr.in') },
      };
      const attachedLoader = jest.fn(async (query: { agentId: string; actionId?: string[] }) =>
        query.actionId ? [shortAction] : [shortAction],
      );
      const attached = await loadAgentActionSets(
        {
          id: 'agent-short',
          actions: [`wttr---in${actionDelimiter}act-short`],
          tools: [`get${actionDelimiter}wttr_in`],
        },
        attachedLoader,
      );
      expect(attached).toEqual([shortAction]);
      expect(attachedLoader).toHaveBeenCalledWith({
        agentId: 'agent-short',
        actionId: ['act-short'],
      });

      const legacyLoader = jest.fn(async () => [shortAction]);
      const legacy = await loadAgentActionSets(
        {
          id: 'agent-short-legacy',
          actions: undefined,
          tools: [`get${actionDelimiter}wttr_in`],
        },
        legacyLoader,
      );
      expect(legacy).toEqual([shortAction]);
    });

    it('strips stray tools on an abandoned domain when moving an action so detached actions cannot be uncovered', () => {
      const domD = legacyActionDomainEncode('secret.example.com');
      const domE = legacyActionDomainEncode('other.example.com');
      const planned = planAgentActionUpdate({
        agentActions: [`${domD}${actionDelimiter}act-b`],
        agentTools: [`noop${actionDelimiter}${domD}`, `secretOp${actionDelimiter}${domD}`],
        incomingFunctions: [{ function: { name: 'noop' } }],
        incomingMetadata: { domain: 'other.example.com' },
        actionId: 'act-b',
        requestedActionId: 'act-b',
        encodedDomain: domE,
        legacyDomain: domE,
        previousLegacyDomain: domD,
        storedAction: {
          metadata: {
            domain: 'secret.example.com',
            raw_spec: makeSpec('noop', 'secret.example.com'),
          },
        },
      });

      expect(planned.actions).toEqual([`${domE}${actionDelimiter}act-b`]);
      expect(planned.tools).toEqual([`noop${actionDelimiter}${domE}`]);
    });

    it('preserves already-active legacy action tools when restoring a snapshot of an older agent without actions refs', async () => {
      const legacyDom = legacyActionDomainEncode('api.weather.com');
      const legacyTool = `getWeather${actionDelimiter}${legacyDom}`;
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: {
          _id: agentId,
          id: 'agent-legacy',
          tools: [legacyTool, 'web_search'],
          actions: undefined,
          updatedAt,
        },
        versionTools: [legacyTool, 'web_search'],
        versionActions: undefined,
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toBeUndefined();
      expect(plan.tools).toEqual(['web_search', legacyTool]);
    });

    it('drops orphaned action tools when restoring a snapshot with an explicit empty actions array', async () => {
      const legacyDom = legacyActionDomainEncode('api.weather.com');
      const legacyTool = `getWeather${actionDelimiter}${legacyDom}`;
      const plan = await authorizeAgentRestore({
        ...noFiles,
        userId: 'owner-1',
        agent: {
          _id: agentId,
          id: 'agent-empty-actions',
          tools: [legacyTool, 'web_search'],
          actions: undefined,
          updatedAt,
        },
        versionTools: [legacyTool, 'web_search'],
        versionActions: [],
        authorizeTools: passthroughTools,
        getPermissions: noPermissions,
      });

      expect(plan.actions).toEqual([]);
      expect(plan.tools).toEqual(['web_search']);
    });

    it('deleteActionForRequest removes legacy HTTPS operation tools so deleting an action cannot uncover a detached HTTPS sibling', async () => {
      const legacyHttpsKey = legacyActionDomainEncode('https://api.example.com');
      const currentEncoded = Buffer.from('api.example.com').toString('base64').substring(0, 10);
      const updateAgent = jest.fn(async () => ({}));
      const deleteAction = jest.fn(async () => ({}));
      const deleteTokens = jest.fn(async () => ({}));

      const outcome = await deleteActionForRequest(
        {
          agentId: 'agent-https',
          actionId: 'act-a',
          actions: [`${currentEncoded}${actionDelimiter}act-a`],
          tools: [`ping${actionDelimiter}${legacyHttpsKey}`, 'web_search'],
          userId: 'owner-1',
        },
        {
          updateAgent,
          deleteAction,
          deleteTokens,
          getActions: async () => [
            {
              action_id: 'act-a',
              metadata: {
                domain: 'https://api.example.com',
                raw_spec: makeSpec('ping', 'https://api.example.com'),
              },
            },
          ],
        },
      );

      expect(outcome).toBe('deleted');
      expect(updateAgent).toHaveBeenCalledWith(
        { id: 'agent-https' },
        { tools: ['web_search'], actions: [] },
        expect.anything(),
      );
    });

    it('loadAttachedAgentActions forwards primary read option when requested', async () => {
      const getActions = jest.fn(async () => [{ action_id: 'act-1' }]);
      await loadAttachedAgentActions(
        'agent-1',
        [`api---example---com${actionDelimiter}act-1`],
        getActions,
        { primary: true },
      );
      expect(getActions).toHaveBeenCalledWith({ agentId: 'agent-1', actionId: ['act-1'] }, true, {
        primary: true,
      });
    });
  });
});

describe('getAgentRestoreErrorStatus', () => {
  it.each([409, 413])('keeps the status of a refused restore (%i)', (statusCode) => {
    expect(getAgentRestoreErrorStatus(Object.assign(new Error('refused'), { statusCode }))).toBe(
      statusCode,
    );
  });

  it('answers 500 for anything else, whatever status it carries', () => {
    expect(
      getAgentRestoreErrorStatus(Object.assign(new Error('upstream'), { statusCode: 404 })),
    ).toBe(500);
    expect(getAgentRestoreErrorStatus(null)).toBe(500);
  });
});

describe('createVersionRestore', () => {
  const picture = (name: string) => ({
    source: 'local',
    filepath: `/images/editor/agent-agent_1-avatar-${name}.png`,
  });

  it.each([
    ['its file is gone', async () => false, true],
    ['its file is there', async () => true, false],
    [
      'storage is unavailable',
      async (): Promise<boolean> => {
        throw new Error('storage down');
      },
      false,
    ],
  ])(
    'keeps the current picture only if the old file is gone, when %s',
    async (_, hasStoredFile, keepAvatar) => {
      const revertAgentVersion = jest.fn();
      const restore = createVersionRestore({
        db: { revertAgentVersion },
        pictures: createAgentPictures({ hasStoredFile } as unknown as AgentPictureStorage),
      });

      await restore(
        { user: { id: 'editor' } },
        {
          agentId: 'agent_1',
          current: picture('2'),
          version: { avatar: picture('1') },
          versionIndex: 0,
          options: {},
        },
      );

      expect(revertAgentVersion).toHaveBeenCalledWith({ id: 'agent_1' }, 0, {
        keepAvatar,
        updatingUserId: 'editor',
      });
    },
  );
});
