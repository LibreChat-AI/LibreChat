import { Constants } from 'librechat-data-provider';
import type { PersistedMcpContentPart } from './mcpIdentity';
import {
  createMcpRunStepRecorder,
  createMcpServerNameResolver,
  resolveInputMcpServerNames,
  resolveResponseMcpServerNames,
  stampLiveMcpToolCallIdentities,
  stampMcpServerIdentities,
  stampMcpServerIdentitiesOnMessages,
} from './mcpIdentity';
import { buildRunToolSet } from './tools';

describe('stampMcpServerIdentities', () => {
  it('preserves exact nested execution identity over an ambiguous parsed boundary', () => {
    const contentParts = [
      {
        tool_call: {
          name: 'subagent',
          subagent_content: [
            {
              tool_call: {
                name: 'lookup_mcp_foo_mcp_bar',
                mcpServerName: 'bar',
              },
            },
          ],
        },
      },
    ];

    stampMcpServerIdentities({
      contentParts,
      roots: [{ accessibleMcpServerNames: ['bar', 'foo_mcp_bar'] }],
    });

    expect(contentParts[0].tool_call.subagent_content?.[0].tool_call.mcpServerName).toBe('bar');
  });

  it('uses resolved tool definitions and mcpAvailableTools before parsing a legacy tool key', () => {
    const contentParts: PersistedMcpContentPart[] = [
      { tool_call: { name: 'gitlab-get_mcp_server_version_mcp_bar' } },
      { tool_call: { name: 'deferred_mcp_info_mcp_bar' } },
    ];

    stampMcpServerIdentities({
      contentParts,
      roots: [
        {
          accessibleMcpServerNames: ['bar', 'version_mcp_bar', 'info_mcp_bar'],
          toolDefinitions: [
            {
              name: 'gitlab-get_mcp_server_version_mcp_bar',
              serverName: 'bar',
            },
          ],
          mcpAvailableTools: {
            bar: {
              deferred_mcp_info_mcp_bar: { function: {} },
            },
          },
        },
      ],
    });

    expect(contentParts[0]?.tool_call?.mcpServerName).toBe('bar');
    expect(contentParts[1]?.tool_call?.mcpServerName).toBe('bar');
  });
});

describe('stampMcpServerIdentitiesOnMessages', () => {
  it('stamps server-owned identities without mutating input messages or forging ambiguous names', () => {
    const messages = [
      {
        tool_calls: [
          {
            id: 'call_known',
            type: 'function',
            function: { name: 'gitlab-get_mcp_server_version_mcp_bar', arguments: '{}' },
          },
          {
            id: 'call_ambiguous',
            type: 'function',
            function: { name: 'legacy_mcp_tool_mcp_bar', arguments: '{}' },
          },
        ],
      },
      {
        content: [{ tool_call: { id: 'call_deferred', name: 'deferred_mcp_query_mcp_bar' } }],
      },
      {
        additional_kwargs: {
          tool_calls: [{ function: { name: 'legacy_mcp_Connector__Company' } }],
        },
      },
    ];
    const primary = {
      id: 'primary',
      accessibleMcpServerNames: ['bar', 'version_mcp_bar', 'Connector: Company'],
      toolDefinitions: [
        { name: `${Constants.mcp_all}${Constants.mcp_delimiter}bar` },
        {
          name: 'gitlab-get_mcp_server_version_mcp_bar',
          serverName: 'bar',
        },
        {
          name: 'legacy_mcp_Connector__Company',
          serverName: 'Connector: Company',
        },
      ],
      mcpAvailableTools: {
        bar: {
          deferred_mcp_query_mcp_bar: { function: {} },
        },
      },
    };

    const stamped = stampMcpServerIdentitiesOnMessages({
      messages,
      roots: [primary],
    });

    expect(messages[0].tool_calls?.[0]).not.toHaveProperty('mcpServerName');
    expect(messages[0].tool_calls?.[0]).not.toHaveProperty('name');
    expect(stamped[0].tool_calls?.[0]).toEqual({
      id: 'call_known',
      type: 'function',
      function: { name: 'gitlab-get_mcp_server_version_mcp_bar', arguments: '{}' },
      mcpServerName: 'bar',
    });
    expect(stamped[0].tool_calls?.[1]).not.toHaveProperty('mcpServerName');
    expect(stamped[1].content?.[0].tool_call).toMatchObject({ mcpServerName: 'bar' });
    expect(stamped[2].additional_kwargs?.tool_calls?.[0]).toEqual({
      function: { name: 'legacy_mcp_Connector__Company' },
      mcpServerName: 'Connector__Company',
    });

    const toolSet = buildRunToolSet(primary, null, null, stamped);
    expect(toolSet.has('gitlab-get_mcp_server_version_mcp_bar')).toBe(true);
    expect(toolSet.has('deferred_mcp_query_mcp_bar')).toBe(true);
    expect(toolSet.has('legacy_mcp_tool_mcp_bar')).toBe(false);
  });

  it('strips spoofed caller mcpServerName when trustExisting is false and skips excluded client tools', () => {
    const messages = [
      {
        tool_calls: [
          {
            id: 'call_spoof',
            type: 'function',
            function: { name: 'legacy_mcp_tool_mcp_bar', arguments: '{}' },
            mcpServerName: 'bar',
          },
        ],
      },
      {
        content: [
          {
            tool_call: {
              id: 'call_client',
              name: 'client_tool_mcp_bar',
              mcpServerName: 'bar',
            },
          },
        ],
      },
    ];

    const stamped = stampMcpServerIdentitiesOnMessages({
      messages,
      roots: [
        {
          accessibleMcpServerNames: ['bar'],
          toolDefinitions: [{ name: 'client_tool_mcp_bar', serverName: 'bar' }],
        },
      ],
      trustExisting: false,
      excludeToolNames: new Set(['client_tool_mcp_bar']),
    });

    expect(stamped[0].tool_calls?.[0]).not.toHaveProperty('mcpServerName');
    expect(stamped[1].content?.[0].tool_call).not.toHaveProperty('mcpServerName');
    expect(messages[0].tool_calls?.[0].mcpServerName).toBe('bar');
  });
});

describe('createMcpServerNameResolver', () => {
  it('prefers toolRegistry raw names then mcpAvailableTools', () => {
    const resolve = createMcpServerNameResolver(
      new Map([
        [
          'agent-a',
          {
            toolRegistry: {
              get: (name: string) =>
                name === 'lookup_mcp_bar' ? { mcpRawServerName: 'bar' } : undefined,
            },
            mcpAvailableTools: {
              'Connector: Company': {
                search_mcp_Connector__Company: { function: {} },
              },
            },
          },
        ],
      ]),
    );

    expect(resolve('lookup_mcp_bar', 'agent-a')).toBe('bar');
    expect(resolve('search_mcp_Connector__Company', 'agent-a')).toBe('Connector__Company');
    expect(resolve('lookup_mcp_bar', 'missing')).toBeUndefined();
  });
});

describe('stampLiveMcpToolCallIdentities and createMcpRunStepRecorder', () => {
  it('stamps function-shaped run-step tool calls without mutating name', () => {
    const resolve = jest.fn(() => 'server');
    const recorded = new Map<string, string>();
    const toolCalls = [
      {
        id: 'call-1',
        function: { name: 'lookup_mcp_server', arguments: '{}' },
      },
    ];

    stampLiveMcpToolCallIdentities(toolCalls, resolve, 'lazy-agent', recorded);

    expect(resolve).toHaveBeenCalledWith('lookup_mcp_server', 'lazy-agent');
    expect(toolCalls[0]).toEqual({
      id: 'call-1',
      function: { name: 'lookup_mcp_server', arguments: '{}' },
      mcpServerName: 'server',
    });
    expect(recorded.get('call-1')).toBe('server');
  });

  it('captures per-agent live MCP identities across on_run_step calls and delegates all arguments', () => {
    const recorder = createMcpRunStepRecorder(
      new Map([
        [
          'primary',
          {
            toolRegistry: {
              get: (name: string) =>
                name === 'gitlab-get_mcp_server_version_mcp_bar'
                  ? { mcpRawServerName: 'bar' }
                  : undefined,
            },
          },
        ],
        [
          'handoff',
          {
            mcpAvailableTools: {
              'Connector: Company': {
                query_mcp_Connector__Company: { function: {} },
              },
            },
          },
        ],
      ]),
      'primary',
    );
    const delegate = { handle: jest.fn() };
    const wrapped = recorder.wrapRunStep(delegate);

    const stepA = {
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call_a', name: 'gitlab-get_mcp_server_version_mcp_bar' }],
      },
    };
    const stepB = {
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call_b', name: 'query_mcp_Connector__Company' }],
      },
    };
    const graph = { id: 'g1' };

    wrapped.handle('on_run_step', stepA, undefined, graph);
    wrapped.handle('on_run_step', stepB, { agent_id: 'handoff' }, graph);

    expect(recorder.recorded.get('call_a')).toBe('bar');
    expect(recorder.recorded.get('call_b')).toBe('Connector__Company');
    expect(delegate.handle).toHaveBeenCalledWith('on_run_step', stepA, undefined, graph);
    expect(delegate.handle).toHaveBeenCalledWith(
      'on_run_step',
      stepB,
      { agent_id: 'handoff' },
      graph,
    );
  });
});

describe('resolveResponseMcpServerNames and resolveInputMcpServerNames', () => {
  it('prefers live identities over ambiguous boundaries and skips client-declared tools', () => {
    const resolved = resolveResponseMcpServerNames({
      response: {
        tools: [{ type: 'function', name: 'custom_mcp_bar' }],
        output: [
          {
            type: 'function_call',
            call_id: 'call_live',
            name: 'lookup_mcp_foo_mcp_bar',
          },
          {
            type: 'function_call',
            call_id: 'call_client',
            name: 'custom_mcp_bar',
          },
          {
            type: 'function_call',
            call_id: 'call_catalog',
            name: 'search_mcp_Connector__Company',
          },
        ],
      },
      roots: [
        {
          accessibleMcpServerNames: ['bar', 'foo_mcp_bar', 'Connector: Company'],
          mcpAvailableTools: {
            'Connector: Company': {
              search_mcp_Connector__Company: { function: {} },
            },
          },
        },
      ],
      liveServerNames: new Map([['call_live', 'bar']]),
    });

    expect(resolved).toEqual({
      call_live: 'bar',
      call_catalog: 'Connector__Company',
    });
  });

  it('resolves input MCP identities only from server-owned metadata and skips excluded tools', () => {
    const resolved = resolveInputMcpServerNames({
      content: [
        { tool_call: { id: 'c1', name: 'gitlab-get_mcp_server_version_mcp_bar' } },
        { tool_call: { id: 'c2', name: 'legacy_mcp_tool_mcp_bar' } },
        { tool_call: { id: 'c3', name: 'client_tool_mcp_bar' } },
      ],
      roots: [
        {
          accessibleMcpServerNames: ['bar'],
          toolDefinitions: [
            { name: 'gitlab-get_mcp_server_version_mcp_bar', serverName: 'bar' },
            { name: 'client_tool_mcp_bar', serverName: 'bar' },
          ],
        },
      ],
      excludeToolNames: new Set(['client_tool_mcp_bar']),
    });

    expect(resolved).toEqual({ c1: 'bar' });
  });
});
