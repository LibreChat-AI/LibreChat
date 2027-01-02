import { AIMessage } from '@langchain/core/messages';
import { tool } from '@librechat/agents/langchain/tools';
import { Constants, TOOL_DISPATCHER_NAME } from 'librechat-data-provider';
import { ToolNode, TOOL_DISPATCHER_NAME as sdkDispatcherName } from '@librechat/agents';
import type { IContextEntry } from '@librechat/data-schemas';
import type { LCTool } from '@librechat/agents';
import type { LiveToolGroups, PlanToolDefinition, ToolPlanAgent } from './tools';
import {
  applyToolPlan,
  bindToolPlan,
  collectAnchoredToolNames,
  collectToolGroups,
  findToolResets,
  getToolDispatch,
  getToolGroupKey,
  hasSdkToolDispatcher,
  planTools,
  renderToolGroupUpdate,
} from './tools';

const mcpTool = (name: string, server: string, description = name): LCTool => ({
  name: `${name}${Constants.mcp_delimiter}${server}`,
  serverName: server,
  description,
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
});

function entries({ groups }: LiveToolGroups): IContextEntry[] {
  return Array.from(groups, ([key, { value }]) => ({ key, value }));
}

describe('turnContext tool groups', () => {
  it('collects groups in deterministic order (builtins, MCP sorted by name, actions/agent)', async () => {
    const agent: ToolPlanAgent = {
      toolDefinitions: [
        mcpTool('z_search', 'zeta'),
        mcpTool('a_search', 'alpha'),
        { name: 'web_search', description: 'web' },
      ],
      selectedToolNames: [`missing${Constants.mcp_delimiter}offline`],
    };
    const collected = await collectToolGroups({
      agent,
      getInstructions: async (servers) => {
        expect(servers).toEqual(['alpha', 'zeta']);
        return { alpha: 'Alpha rules' };
      },
      getHidden: async () => ['secret'],
    });

    expect([...collected.groups.keys()]).toEqual([
      'tool:builtin:web_search',
      'tool:mcp:alpha',
      'tool:mcp:zeta',
    ]);
    expect(collected.unavailable.has('tool:mcp:offline')).toBe(true);
    expect(collected.hidden.has('tool:mcp:secret')).toBe(true);
  });

  it('pins disabled anchored tools, defers newly enabled tools, and enforces live access in getToolDispatch', async () => {
    const alphaTool = mcpTool('search', 'alpha');
    const betaTool = mcpTool('fetch', 'beta');
    const firstAgent: ToolPlanAgent = { toolDefinitions: [alphaTool] };
    const firstGroups = await collectToolGroups({
      agent: firstAgent,
      getInstructions: async () => ({ alpha: 'Alpha rules' }),
    });
    const anchor = entries(firstGroups);

    // Turn 2: alpha switched off, beta switched on
    const turn2Agent: ToolPlanAgent = {
      toolDefinitions: [betaTool],
    };
    const turn2Groups = await collectToolGroups({
      agent: turn2Agent,
      getAccessible: async () => ['alpha', 'beta'],
    });
    const plan2 = planTools({
      agent: turn2Agent,
      anchor,
      toolGroups: turn2Groups,
      dispatch: true,
    });

    applyToolPlan(turn2Agent, plan2);
    expect(turn2Agent.toolDefinitions?.find((t) => t.name === alphaTool.name)?.disabled).toEqual({
      reason: 'switched off',
    });
    expect(turn2Agent.toolDefinitions?.find((t) => t.name === betaTool.name)?.defer_loading).toBe(
      true,
    );
    expect(plan2.mcpInstructions).toContain('Alpha rules');
    expect(getToolDispatch(turn2Agent)?.canDispatch?.(betaTool.name)).toBe(true);
    expect(getToolDispatch(turn2Agent)?.canDispatch?.(alphaTool.name)).toBe(false);

    // Turn 3: user loses access to beta (no longer loaded); dispatcher rejects beta
    const turn3Agent: ToolPlanAgent = {
      toolDefinitions: [],
    };
    const turn3Groups = await collectToolGroups({
      agent: turn3Agent,
      getAccessible: async () => ['alpha'],
    });
    const plan3 = planTools({
      agent: turn3Agent,
      anchor,
      toolGroups: turn3Groups,
      dispatch: true,
    });
    applyToolPlan(turn3Agent, plan3);
    expect(getToolDispatch(turn3Agent)?.canDispatch?.(betaTool.name)).toBe(false);
  });

  it('drops schemas and instructions and declares a reset when an anchored MCP server is hidden or removed', async () => {
    const alphaTool = mcpTool('search', 'alpha');
    const firstGroups = await collectToolGroups({
      agent: { toolDefinitions: [alphaTool] },
      getInstructions: async () => ({ alpha: 'Secret alpha instructions' }),
    });
    const anchor = entries(firstGroups);

    // Profile-hidden server
    const hiddenGroups = await collectToolGroups({
      agent: { toolDefinitions: [] },
      getHidden: async () => ['alpha'],
    });
    expect(findToolResets(anchor, hiddenGroups)).toEqual(['mcp_hidden']);
    const hiddenPlan = planTools({
      agent: { toolDefinitions: [] },
      anchor,
      toolGroups: hiddenGroups,
      dispatch: true,
    });
    expect(hiddenPlan.toolDefinitions).toEqual([]);
    expect(hiddenPlan.mcpInstructions).toBe('');

    // Removed / ACL-revoked server (not in accessible set)
    const removedGroups = await collectToolGroups({
      agent: { toolDefinitions: [] },
      getAccessible: async () => ['other_server'],
    });
    expect(findToolResets(anchor, removedGroups)).toEqual(['mcp_hidden']);
    const removedPlan = planTools({
      agent: { toolDefinitions: [] },
      anchor,
      toolGroups: removedGroups,
      dispatch: true,
    });
    expect(removedPlan.toolDefinitions).toEqual([]);
    expect(removedPlan.mcpInstructions).toBe('');

    // User-sourced server sharing a hidden YAML server name stays live
    const userOwnedGroups = await collectToolGroups({
      agent: { toolDefinitions: [alphaTool] },
      getHidden: async () => ['alpha'],
    });
    expect(findToolResets(anchor, userOwnedGroups)).toEqual([]);
  });

  it('announces newly enabled and switched-off tool groups via renderToolGroupUpdate', async () => {
    const betaTool = mcpTool('fetch', 'beta', 'Fetch a URL');
    const groups = await collectToolGroups({
      agent: { toolDefinitions: [betaTool] },
      getInstructions: async () => ({ beta: 'Use fetch carefully' }),
    });
    const value = groups.groups.get('tool:mcp:beta')!.value;

    const added = renderToolGroupUpdate('tool:mcp:beta', value, null, {});
    expect(added).toContain('call_tool');
    expect(added).toContain('Use fetch carefully');
    expect(added).toContain(betaTool.name);

    const disabled = renderToolGroupUpdate('tool:mcp:beta', null, value, {});
    expect(disabled).toContain('switched off');
  });

  it('bindToolPlan exposes live getters for toolRegistry and toolDispatch after applyToolPlan', () => {
    const agent: ToolPlanAgent = {
      toolDefinitions: [{ name: 'late', defer_loading: true }],
      toolRegistry: new Map([['late', { name: 'late', defer_loading: true }]]),
    };
    const context = bindToolPlan({ agentId: 'a1' }, agent);
    expect(context.toolDispatch).toBeUndefined();

    agent.toolDispatch = true;
    expect(context.toolDispatch?.canDispatch?.('late')).toBe(true);
    expect(context.toolRegistry?.has('late')).toBe(true);
  });

  it('maps colliding base tool names on two MCP servers to distinct groups', () => {
    expect(getToolGroupKey(mcpTool('search', 'alpha'))).toBe('tool:mcp:alpha');
    expect(getToolGroupKey(mcpTool('search', 'beta'))).toBe('tool:mcp:beta');
  });

  it('keeps an anchored tool reachable and requests a segment reset when defer_loading is enabled', async () => {
    const alphaTool = mcpTool('search', 'alpha');
    const firstGroups = await collectToolGroups({
      agent: { toolDefinitions: [alphaTool] },
      getInstructions: async () => ({ alpha: 'Alpha rules' }),
    });
    const anchor = entries(firstGroups);

    const deferredAgent: ToolPlanAgent = {
      toolDefinitions: [{ ...alphaTool, defer_loading: true }],
      toolRegistry: new Map([[alphaTool.name, { ...alphaTool, defer_loading: true }]]),
    };
    const deferredGroups = await collectToolGroups({
      agent: deferredAgent,
      getAccessible: async () => ['alpha'],
    });
    expect(findToolResets(anchor, deferredGroups)).toEqual(['tools']);

    const plan = planTools({
      agent: deferredAgent,
      anchor,
      toolGroups: deferredGroups,
      dispatch: true,
    });
    applyToolPlan(deferredAgent, plan);
    const boundAlpha = deferredAgent.toolDefinitions?.find((t) => t.name === alphaTool.name);
    expect(boundAlpha?.disabled).toBeUndefined();
    expect(boundAlpha?.defer_loading).toBe(false);
    expect(deferredAgent.toolRegistry?.get(alphaTool.name)?.defer_loading).toBe(false);
  });

  it('retains raw MCP server identity so colliding normalized names do not mask hidden or removed servers', async () => {
    const spaceServer: LCTool = {
      ...mcpTool('search', 'Sales_Force'),
      serverName: 'Sales Force',
    };
    const underscoreServer: LCTool = {
      ...mcpTool('search', 'Sales_Force'),
      serverName: 'Sales_Force',
    };
    const firstGroups = await collectToolGroups({
      agent: { toolDefinitions: [spaceServer] },
      getInstructions: async () => ({ 'Sales Force': 'Confidential Sales Force rules' }),
    });
    const anchor = entries(firstGroups);

    const replacementGroups = await collectToolGroups({
      agent: { toolDefinitions: [underscoreServer] },
      getHidden: async () => ['Sales Force'],
      getAccessible: async () => ['Sales_Force'],
    });
    expect(findToolResets(anchor, replacementGroups)).toEqual(['mcp_hidden']);

    const plan = planTools({
      agent: { toolDefinitions: [underscoreServer] },
      anchor,
      toolGroups: replacementGroups,
      dispatch: true,
    });
    expect(plan.mcpInstructions).not.toContain('Confidential Sales Force rules');

    // Also re-anchor and refuse binding when both raw servers remain accessible and the colliding
    // server takes over the normalized MCP group key.
    const takeoverGroups = await collectToolGroups({
      agent: { toolDefinitions: [underscoreServer] },
      getHidden: async () => [],
      getAccessible: async () => ['Sales Force', 'Sales_Force'],
    });
    expect(findToolResets(anchor, takeoverGroups)).toEqual(['tools']);

    const takeoverPlan = planTools({
      agent: { toolDefinitions: [underscoreServer] },
      anchor,
      toolGroups: takeoverGroups,
      dispatch: true,
    });
    expect(takeoverPlan.mcpInstructions).not.toContain('Confidential Sales Force rules');
    expect(takeoverPlan.toolDefinitions[0]).toMatchObject({
      name: underscoreServer.name,
      defer_loading: true,
    });

    // When both colliding servers are loaded simultaneously with distinct tool names, re-anchoring
    // converges on the complete owner set and preserves both servers' instructions.
    const bothLoaded = await collectToolGroups({
      agent: {
        toolDefinitions: [
          spaceServer,
          { ...mcpTool('query', 'Sales_Force'), serverName: 'Sales_Force' },
        ],
      },
      getInstructions: async () => ({
        'Sales Force': 'Sales Force rules',
        Sales_Force: 'Sales_Force rules',
      }),
      getHidden: async () => [],
      getAccessible: async () => ['Sales Force', 'Sales_Force'],
    });
    expect(findToolResets(anchor, bothLoaded)).toEqual(['tools']);

    const reanchored = entries(bothLoaded);
    expect(findToolResets(reanchored, bothLoaded)).toEqual([]);
    const convergedPlan = planTools({
      agent: {
        toolDefinitions: [
          spaceServer,
          { ...mcpTool('query', 'Sales_Force'), serverName: 'Sales_Force' },
        ],
      },
      anchor: reanchored,
      toolGroups: bothLoaded,
      dispatch: true,
    });
    expect(convergedPlan.mcpInstructions).toContain('Sales Force rules');
    expect(convergedPlan.mcpInstructions).toContain('Sales_Force rules');
    expect(convergedPlan.toolDefinitions.every((d) => d.defer_loading !== true)).toBe(true);
  });

  it('requests a reset and preserves programmatic toolRegistry access when direct caller is removed', async () => {
    const alphaTool = mcpTool('search', 'alpha');
    const firstGroups = await collectToolGroups({
      agent: { toolDefinitions: [alphaTool] },
    });
    const anchor = entries(firstGroups);

    const ptcOnly: LCTool = { ...alphaTool, allowed_callers: ['code_execution'] };
    const ptcAgent: ToolPlanAgent = {
      toolDefinitions: [ptcOnly],
      toolRegistry: new Map([[alphaTool.name, ptcOnly]]),
    };
    const ptcGroups = await collectToolGroups({
      agent: ptcAgent,
      getAccessible: async () => ['alpha'],
    });
    expect(findToolResets(anchor, ptcGroups)).toEqual(['tools']);

    const plan = planTools({
      agent: ptcAgent,
      anchor,
      toolGroups: ptcGroups,
      dispatch: true,
    });
    applyToolPlan(ptcAgent, plan);
    expect(ptcAgent.toolDefinitions?.find((t) => t.name === alphaTool.name)?.disabled).toEqual({
      reason: 'unavailable',
    });
    expect(
      (ptcAgent.toolRegistry?.get(alphaTool.name) as PlanToolDefinition | undefined)?.disabled,
    ).toBeUndefined();
    expect(ptcAgent.toolRegistry?.get(alphaTool.name)?.allowed_callers).toEqual(['code_execution']);
  });

  it('keeps late MCP sign-in additions written to the original toolRegistry visible through the planned registry', async () => {
    const alphaTool = mcpTool('search', 'alpha');
    const firstGroups = await collectToolGroups({ agent: { toolDefinitions: [alphaTool] } });
    const anchor = entries(firstGroups);

    const originalRegistry = new Map<string, LCTool>();
    const agent: ToolPlanAgent = {
      toolDefinitions: [],
      toolRegistry: originalRegistry,
    };
    const groups = await collectToolGroups({
      agent,
      getAccessible: async () => ['alpha'],
    });
    const plan = planTools({ agent, anchor, toolGroups: groups, dispatch: true });
    applyToolPlan(agent, plan);

    const lateSignedInTool = mcpTool('signed_in_action', 'oauth_srv');
    originalRegistry.set(lateSignedInTool.name, lateSignedInTool);

    expect(agent.toolRegistry?.has(lateSignedInTool.name)).toBe(true);
    expect(agent.toolRegistry?.get(lateSignedInTool.name)).toEqual(lateSignedInTool);
    expect([...(agent.toolRegistry?.keys() ?? [])]).toContain(lateSignedInTool.name);
    expect(originalRegistry.has(alphaTool.name)).toBe(false);

    // Same-name anchored tool returning via MCP sign-in supersedes its disabled placeholder.
    expect(
      (agent.toolRegistry?.get(alphaTool.name) as PlanToolDefinition | undefined)?.disabled,
    ).toEqual({ reason: 'switched off' });
    const authenticatedAlpha: LCTool = { ...alphaTool, defer_loading: true };
    originalRegistry.set(alphaTool.name, authenticatedAlpha);
    expect(agent.toolRegistry?.get(alphaTool.name)).toEqual(authenticatedAlpha);
    expect(
      [...(agent.toolRegistry?.entries() ?? [])].find(([k]) => k === alphaTool.name)?.[1],
    ).toEqual(authenticatedAlpha);

    // Late deferred sign-in tools are reachable through getToolDispatch and bindToolPlan,
    // while non-deferred late tools stay outside the dispatcher policy.
    const lateDeferred: LCTool = {
      ...mcpTool('deferred_oauth', 'oauth_srv'),
      defer_loading: true,
    };
    const policy = getToolDispatch(agent);
    const bound = bindToolPlan({}, agent);
    expect(policy?.canDispatch?.(lateDeferred.name)).toBe(false);
    originalRegistry.set(lateDeferred.name, lateDeferred);
    expect(policy?.canDispatch?.(lateDeferred.name)).toBe(true);
    expect(bound.toolDispatch?.canDispatch?.(lateDeferred.name)).toBe(true);
    expect(policy?.canDispatch?.(alphaTool.name)).toBe(true);
    expect(policy?.canDispatch?.(lateSignedInTool.name)).toBe(false);
  });

  it('instructs the model to use call_tool when a non-anchored mid-segment tool changes schema', async () => {
    const v1 = mcpTool('fetch', 'beta', 'Fetch v1');
    const v2 = mcpTool('fetch', 'beta', 'Fetch v2');
    const g1 = await collectToolGroups({ agent: { toolDefinitions: [v1] } });
    const g2 = await collectToolGroups({ agent: { toolDefinitions: [v2] } });
    const val1 = g1.groups.get('tool:mcp:beta')!.value;
    const val2 = g2.groups.get('tool:mcp:beta')!.value;

    const unanchoredChange = renderToolGroupUpdate(
      'tool:mcp:beta',
      val2,
      val1,
      {},
      true,
      val1,
      false,
    );
    expect(unanchoredChange).toContain('call_tool');
    expect(unanchoredChange).not.toContain('call them directly');

    const anchoredChange = renderToolGroupUpdate('tool:mcp:beta', val2, val1, {}, true, val1, true);
    expect(anchoredChange).toContain('call them directly');
  });

  it('advertises restored anchored tools as direct calls and brand-new tools via call_tool', async () => {
    const anchoredA = mcpTool('search', 'alpha', 'Search');
    const anchoredB = mcpTool('fetch', 'alpha', 'Fetch');
    const brandNewC = mcpTool('summarize', 'alpha', 'Summarize');

    const gAnchor = await collectToolGroups({
      agent: { toolDefinitions: [anchoredA, anchoredB] },
    });
    const gWithoutA = await collectToolGroups({
      agent: { toolDefinitions: [anchoredB] },
    });
    const gRestoredAndNew = await collectToolGroups({
      agent: { toolDefinitions: [anchoredA, anchoredB, brandNewC] },
    });

    const anchorVal = gAnchor.groups.get('tool:mcp:alpha')!.value;
    const withoutAVal = gWithoutA.groups.get('tool:mcp:alpha')!.value;
    const restoredVal = gRestoredAndNew.groups.get('tool:mcp:alpha')!.value;

    const update = renderToolGroupUpdate(
      'tool:mcp:alpha',
      restoredVal,
      withoutAVal,
      {},
      true,
      withoutAVal,
      anchorVal,
    );
    expect(update).toContain('Restored tools.');
    expect(update).toContain('call them directly');
    expect(update).toContain(anchoredA.name);
    expect(update).toContain('New tools.');
    expect(update).toContain('call_tool');
    expect(update.indexOf(anchoredA.name)).toBeLessThan(update.indexOf('New tools.'));
    expect(update.indexOf(brandNewC.name)).toBeGreaterThan(update.indexOf('New tools.'));
  });

  it('preserves toolContextMap instructions for configured deferred built-ins not owned by the plan', async () => {
    const deferredWebSearch: LCTool = {
      name: 'web_search',
      description: 'Search the web',
      defer_loading: true,
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    };
    const alphaTool = mcpTool('search', 'alpha');
    const agent: ToolPlanAgent = {
      toolDefinitions: [deferredWebSearch, alphaTool],
      toolRegistry: new Map([
        [deferredWebSearch.name, deferredWebSearch],
        [alphaTool.name, alphaTool],
      ]),
      toolContextMap: {
        web_search: 'Use web_search and cite sources.',
      },
    };
    const groups = await collectToolGroups({ agent });
    const anchor = entries(groups);
    const plan = planTools({ agent, anchor, toolGroups: groups, dispatch: true });
    applyToolPlan(agent, plan);

    expect(agent.toolContextMap?.web_search).toBe('Use web_search and cite sources.');
  });

  it('uses global anchor membership when a tool moves between built-in groups (code -> skills)', async () => {
    const executeCode: LCTool = {
      name: 'execute_code',
      description: 'Run code',
      parameters: { type: 'object', properties: {} },
    };
    const readFile: LCTool = {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    };
    const skillTool: LCTool = {
      name: 'skill',
      description: 'Run skill',
      parameters: { type: 'object', properties: {} },
    };

    const gWithCode = await collectToolGroups({
      agent: { toolDefinitions: [executeCode, readFile, skillTool], codeEnvAvailable: true },
    });
    const anchor = entries(gWithCode);
    const globalAnchored = collectAnchoredToolNames(anchor);
    expect(globalAnchored.has('read_file')).toBe(true);

    const gSkillsPrev = await collectToolGroups({
      agent: { toolDefinitions: [skillTool], codeEnvAvailable: false },
    });
    const gSkillsAfterCodeOff = await collectToolGroups({
      agent: { toolDefinitions: [readFile, skillTool], codeEnvAvailable: false },
    });

    const update = renderToolGroupUpdate(
      'tool:builtin:skills',
      gSkillsAfterCodeOff.groups.get('tool:builtin:skills')!.value,
      gSkillsPrev.groups.get('tool:builtin:skills')!.value,
      {},
      true,
      gSkillsPrev.groups.get('tool:builtin:skills')!.value,
      globalAnchored,
    );
    expect(update).toContain('Restored tools.');
    expect(update).toContain('call them directly');
    expect(update).toContain('read_file');
    expect(update).not.toContain('call_tool');

    // First-time appearance of skills group (code-only -> skills-only) partitions anchored direct vs new deferred tools.
    const codeOnlyAnchored = new Set(['execute_code', 'read_file']);
    const firstAppearance = renderToolGroupUpdate(
      'tool:builtin:skills',
      gSkillsAfterCodeOff.groups.get('tool:builtin:skills')!.value,
      null,
      {},
      false,
      null,
      codeOnlyAnchored,
    );
    expect(firstAppearance).toContain('call them directly');
    expect(firstAppearance).toContain('read_file');
    expect(firstAppearance).toContain('call_tool');
    expect(firstAppearance.indexOf('- read_file:')).toBeLessThan(
      firstAppearance.indexOf('New tools.'),
    );
    expect(firstAppearance.indexOf('- skill:')).toBeGreaterThan(
      firstAppearance.indexOf('New tools.'),
    );
  });

  it('rejects disabled tools and enforces live dispatch access through the real SDK ToolNode', async () => {
    expect(hasSdkToolDispatcher()).toBe(true);
    expect(sdkDispatcherName).toBe(TOOL_DISPATCHER_NAME);

    const alphaTool = mcpTool('search', 'alpha');
    const betaTool = mcpTool('fetch', 'beta');
    const firstGroups = await collectToolGroups({
      agent: { toolDefinitions: [alphaTool] },
    });
    const anchor = entries(firstGroups);

    const turn2Agent: ToolPlanAgent = {
      toolDefinitions: [betaTool],
      toolRegistry: new Map([[betaTool.name, betaTool]]),
    };
    const turn2Groups = await collectToolGroups({
      agent: turn2Agent,
      getAccessible: async () => ['alpha', 'beta'],
    });
    const plan2 = planTools({
      agent: turn2Agent,
      anchor,
      toolGroups: turn2Groups,
      dispatch: true,
    });
    applyToolPlan(turn2Agent, plan2);

    const executed: string[] = [];
    const makeNode = (agent: ToolPlanAgent) =>
      new ToolNode({
        tools: [
          tool(
            async () => {
              executed.push('alpha');
              return 'alpha-result';
            },
            {
              name: alphaTool.name,
              description: 'alpha',
              schema: { type: 'object', properties: { q: { type: 'string' } } },
            },
          ),
          tool(
            async ({ q }: { q?: string }) => {
              const out = `beta:${q ?? ''}`;
              executed.push(out);
              return out;
            },
            {
              name: betaTool.name,
              description: 'beta',
              schema: { type: 'object', properties: { q: { type: 'string' } } },
            },
          ),
        ],
        toolDefinitions: new Map((agent.toolDefinitions ?? []).map((def) => [def.name, def])),
        toolRegistry: agent.toolRegistry,
        toolDispatch: getToolDispatch(agent),
      });

    const node2 = makeNode(turn2Agent);
    const turn2Result = (await node2.invoke({
      messages: [
        new AIMessage({
          content: '',
          tool_calls: [
            { id: 'c1', name: alphaTool.name, args: { q: 'blocked' } },
            {
              id: 'c2',
              name: TOOL_DISPATCHER_NAME,
              args: { name: betaTool.name, arguments: '{"q":"ok"}' },
            },
          ],
        }),
      ],
    })) as { messages: Array<{ content: unknown; tool_call_id: string }> };

    expect(executed).toEqual(['beta:ok']);
    const alphaMsg = turn2Result.messages.find((m) => m.tool_call_id === 'c1');
    const betaMsg = turn2Result.messages.find((m) => m.tool_call_id === 'c2');
    expect(String(alphaMsg?.content)).toContain('switched off');
    expect(betaMsg?.content).toBe('beta:ok');

    // Turn 3: user loses access to beta -> dispatcher rejects beta without executing it.
    const turn3Agent: ToolPlanAgent = {
      toolDefinitions: [],
      toolRegistry: new Map([[betaTool.name, betaTool]]),
    };
    const turn3Groups = await collectToolGroups({
      agent: turn3Agent,
      getAccessible: async () => ['alpha'],
    });
    const plan3 = planTools({
      agent: turn3Agent,
      anchor,
      toolGroups: turn3Groups,
      dispatch: true,
    });
    applyToolPlan(turn3Agent, plan3);

    const node3 = makeNode(turn3Agent);
    const turn3Result = (await node3.invoke({
      messages: [
        new AIMessage({
          content: '',
          tool_calls: [
            {
              id: 'c3',
              name: TOOL_DISPATCHER_NAME,
              args: { name: betaTool.name, arguments: '{"q":"denied"}' },
            },
          ],
        }),
      ],
    })) as { messages: Array<{ content: unknown }> };

    expect(executed).toEqual(['beta:ok']);
    expect(String(turn3Result.messages[0].content)).toContain('not available');
  });

  it.each([{ filteredTools: ['ask_user_question'] }, { includedTools: ['calculator'] }])(
    'drops the admin-hidden Ask user schema and resets once with %j',
    async (adminToolFilter) => {
      const name = 'ask_user_question';
      const ask: LCTool = {
        name,
        description: 'Ask',
        parameters: { type: 'object', properties: {} },
      };
      const initial = await collectToolGroups({ agent: { toolDefinitions: [ask] } });
      const anchor = entries(initial);
      const agent = { toolDefinitions: [], selectedToolNames: [name] };
      expect(findToolResets(anchor, await collectToolGroups({ agent }))).toEqual([]);
      const hidden = await collectToolGroups({ agent, adminToolFilter });
      expect(findToolResets(anchor, hidden)).toEqual(['tools']);
      expect(
        planTools({ agent, anchor, toolGroups: hidden, dispatch: true }).toolDefinitions,
      ).toEqual([]);
      expect(hidden.unavailable.has('tool:builtin:ask_user_question')).toBe(false);
      expect(findToolResets(entries(hidden), hidden)).toEqual([]);
    },
  );

  it('resets and omits an anchored agent tool when admin filteredTools hides it in an open chat', async () => {
    const calcTool: LCTool = {
      name: 'calculator',
      description: 'Do arithmetic',
      parameters: { type: 'object', properties: { input: { type: 'string' } } },
    };
    const turn1Groups = await collectToolGroups({
      agent: { toolDefinitions: [calcTool], selectedToolNames: ['calculator'] },
    });
    const anchor: IContextEntry[] = [
      {
        key: 'tool:agent:calculator',
        value: turn1Groups.groups.get('tool:agent:calculator')!.value,
      },
    ];

    const turn2Groups = await collectToolGroups({
      agent: { toolDefinitions: [], selectedToolNames: ['calculator'] },
      adminToolFilter: { filteredTools: ['calculator'] },
    });
    expect(findToolResets(anchor, turn2Groups)).toContain('tools');
    const plan = planTools({
      agent: { toolDefinitions: [] },
      anchor,
      toolGroups: turn2Groups,
      dispatch: true,
    });
    expect(plan.toolDefinitions.map((def) => def.name)).not.toContain('calculator');
    expect(turn2Groups.unavailable.has('tool:agent:calculator')).toBe(false);
  });
});
