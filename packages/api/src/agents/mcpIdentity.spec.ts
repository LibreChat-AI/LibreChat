import type { PersistedMcpContentPart } from './mcpIdentity';
import {
  buildMcpIdentityMaps,
  createMcpServerNameResolver,
  resolveInputMcpServerNames,
  resolveResponseMcpServerNames,
  stampMcpServerIdentities,
} from './mcpIdentity';

describe('stampMcpServerIdentities', () => {
  it('names the server of a tool that was called through call_tool', () => {
    const args = JSON.stringify({ name: 'search_mcp_docs', arguments: '{}' });
    const contentParts = [{ tool_call: { name: 'call_tool', args, mcpServerName: undefined } }];
    stampMcpServerIdentities({ contentParts, roots: [] });
    expect(contentParts[0].tool_call.mcpServerName).toBe('docs');
  });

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

  it('uses resolved tool definitions, mcpAvailableTools, and plain-object toolRegistry before parsing a legacy tool key', () => {
    const contentParts: PersistedMcpContentPart[] = [
      { tool_call: { name: 'gitlab-get_mcp_server_version_mcp_bar' } },
      { tool_call: { name: 'deferred_mcp_info_mcp_bar' } },
      { tool_call: { name: 'registry_mcp_info_mcp_bar' } },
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
          toolRegistry: {
            registry_mcp_info_mcp_bar: { mcpRawServerName: 'bar' },
          },
        },
      ],
    });

    expect(contentParts[0]?.tool_call?.mcpServerName).toBe('bar');
    expect(contentParts[1]?.tool_call?.mcpServerName).toBe('bar');
    expect(contentParts[2]?.tool_call?.mcpServerName).toBe('bar');
  });

  it('tolerates empty plain-object toolRegistry snapshots in buildMcpIdentityMaps', () => {
    const maps = buildMcpIdentityMaps([{ toolRegistry: {} }]);
    expect(maps.serverByToolName.size).toBe(0);
    expect(maps.knownNames).toEqual([]);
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
