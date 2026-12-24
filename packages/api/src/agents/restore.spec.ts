import { Constants, ResourceType, PermissionBits } from 'librechat-data-provider';
import type {
  RestoredToolsAuthorization,
  RestoredServerConfig,
  PruneRestoredFiles,
} from './restore';
import {
  authorizeAgentRestore,
  getAgentRestoreErrorStatus,
  resolveRestoredMCPServerNames,
} from './restore';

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
