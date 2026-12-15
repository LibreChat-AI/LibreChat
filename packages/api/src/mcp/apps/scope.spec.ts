import type { MCPAppBindingSubject } from './binding';
import { createMCPAppScope, isToolInAppScope } from './scope';
import { createMCPAppBindingCodec } from './binding';

const subject: MCPAppBindingSubject = {
  userId: 'user-1',
  serverName: 'Acme Tools',
  connectionTarget: {
    connectionOwner: 'principal',
    serverConfig: { type: 'sse', url: 'https://example.com/mcp' },
  },
  runtimeTarget: { type: 'sse', url: 'https://example.com/mcp' },
};
const codec = createMCPAppBindingCodec('secret');

function open(tools: string[], toolName = 'open', serverName = subject.serverName) {
  const scope = createMCPAppScope({
    agent: { id: 'agent_a____1', tools },
    serverName,
    toolName,
    resourceUri: 'ui://app',
  });
  const binding = codec.create({ ...subject, serverName }, scope);
  const check = codec.readScope(binding);
  if (!check) {
    throw new Error('The binding carries no scope');
  }
  return { binding, check };
}

describe('MCP App scope', () => {
  it('answers for the agent, the resource and the tools it was made with', () => {
    const { binding, check } = open(['search_mcp_Acme_Tools', 'other_mcp_elsewhere']);

    expect(codec.verify(binding, subject)).toBe(true);
    expect(check.isAgent('agent_a')).toBe(true);
    expect(check.isAgent('agent_b')).toBe(false);
    expect(check.isResource('ui://app')).toBe(true);
    expect(check.isResource('ui://other')).toBe(false);
    expect(check.hasTool('open')).toBe(true);
    expect(check.hasTool('search')).toBe(true);
    expect(check.hasTool('other')).toBe(false);
  });

  it('does not show what it contains', () => {
    const { binding } = open(['search_mcp_Acme_Tools']);

    expect(binding).not.toMatch(/agent_a|search|ui:/);
  });

  it('fails verification when a scope is swapped, widened or removed', () => {
    const narrow = open(['search_mcp_Acme_Tools']).binding;
    const wide = open(['sys__all__sys_mcp_Acme_Tools']).binding;
    const [version, agent, resource, , digest] = narrow.split('.');

    expect(codec.verify([version, agent, resource, '*', digest].join('.'), subject)).toBe(false);
    expect(codec.verify([...wide.split('.').slice(0, 4), digest].join('.'), subject)).toBe(false);
    expect(codec.verify(`v1.${digest}`, subject)).toBe(false);
    expect(codec.verify('v2.', subject)).toBe(false);
    expect(codec.verify('v2', subject)).toBe(false);
  });

  it('carries no scope without an agent', () => {
    const scope = createMCPAppScope({ serverName: 'srv', toolName: 'open', resourceUri: 'ui://a' });
    const binding = codec.create(subject, scope);

    expect(codec.verify(binding, subject)).toBe(true);
    expect(codec.readScope(binding)).toBeUndefined();
  });

  it('reads keys saved with the raw server name', () => {
    expect(open(['search_mcp_Acme Tools']).check.hasTool('search')).toBe(true);
  });

  it('matches a tool whose key dropped the server name, unless that key is another tool', () => {
    const { check } = open(['search_mcp_acme'], 'open', 'acme');
    const has = (toolName: string, catalog: string[]) =>
      isToolInAppScope({ scope: check, serverName: 'acme', toolName, catalog });

    expect(has('acme_search', ['open', 'acme_search'])).toBe(true);
    expect(has('acme_search', ['open', 'acme_search', 'search'])).toBe(false);
    expect(has('search', ['open', 'acme_search', 'search'])).toBe(true);
  });
});
