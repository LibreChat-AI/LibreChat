import { normalizeServerName } from 'librechat-data-provider';
import type { PluginMcpServer } from './types';
import { mergePluginServers, nameServers, nameSkills } from './names';
import { MCP_PLUGIN_SOURCE } from '~/utils/env';

function server(name: string): PluginMcpServer {
  return {
    name,
    options: { type: 'sse', url: 'https://api.example/sse', source: MCP_PLUGIN_SOURCE },
  };
}

function keys(names: string[], claimed: string[] = []): string[] {
  return nameServers(names.map(server), 'acme', new Set(claimed)).map((named) => named.key);
}

describe('nameServers', () => {
  it('keeps a name that a tool name can carry', () => {
    const [named] = nameServers([server('sales-api.v2')], 'acme', new Set());
    expect(named.key).toBe('sales-api.v2');
    expect(named.options).not.toHaveProperty('title');
  });

  it('shows the declared name as the title of a server it renames', () => {
    const [named] = nameServers([server('Sales API')], 'acme', new Set());
    expect(named.key).toBe('Sales_API');
    expect(named.options).toHaveProperty('title', 'Sales API');
  });

  it('sets no title that LibreChat would not accept', () => {
    const [named] = nameServers([server('@acme/tools')], 'acme', new Set());
    expect(named.key).toBe('acme_tools');
    expect(named.options).not.toHaveProperty('title');
  });

  it('puts the plugin name in front of a name that is taken', () => {
    expect(keys(['github', 'jira'], ['github'])).toEqual(['acme-github', 'jira']);
  });

  it('counts up when that name is taken too', () => {
    expect(keys(['github'], ['github', 'acme-github'])).toEqual(['acme-github-2']);
  });

  it('gives the plain name to the server that declares it, in any order', () => {
    expect(keys(['my server', 'my_server'])).toEqual(['acme-my_server', 'my_server']);
    expect(keys(['my_server', 'my server'])).toEqual(['my_server', 'acme-my_server']);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('gives %s a usable name', (name) => {
    expect(keys([name])).toEqual([`acme-${name}`]);
  });

  it('gives every server a name of its own that tool names keep', () => {
    const result = keys(['a b', 'a/b', 'a_b', '销售', ' ', '__proto__'], ['acme-a_b']);
    expect(new Set(result).size).toBe(result.length);
    expect(result.map(normalizeServerName)).toEqual(result);
  });
});

describe('nameSkills', () => {
  const long = 'a'.repeat(64);

  it.each([
    ['review', 'acme', [], 'review'],
    ['review', 'acme', ['review'], 'acme-review'],
    ['help', 'acme', [], 'acme-help'],
    ['review', 'acme.tools', ['review'], 'acme-tools-review'],
    ['review', 'acme', ['review', 'acme-review'], 'review-2'],
    ['review', 'acme', ['review', 'acme-review', 'review-2'], 'review-3'],
    [long, 'acme', [long], `${'a'.repeat(62)}-2`],
    ['claude', 'acme', ['acme-claude'], 'skill-claude-2'],
  ])('calls %s of %s, with %j taken, %s', (name, plugin, claimed, expected) => {
    expect(nameSkills([name], plugin, new Set(claimed)).get(name)).toBe(expected);
  });

  it('serves the skills first whose own names are free', () => {
    const names = nameSkills(['review', 'acme-review'], 'acme', new Set(['review']));
    expect([...names]).toEqual([
      ['acme-review', 'acme-review'],
      ['review', 'review-2'],
    ]);
  });
});

describe('mergePluginServers', () => {
  const { options } = server('any');

  it('adds plugin servers to the configured ones', () => {
    const configured = { own: options };
    expect(mergePluginServers(configured, { github: options })).toEqual({
      servers: { own: options, github: options },
      skipped: [],
    });
    expect(configured).toEqual({ own: options });
  });

  it.each([null, undefined])('works without configured servers (%s)', (configured) => {
    expect(mergePluginServers(configured, { github: options }).servers).toEqual({
      github: options,
    });
  });

  it.each(['my_server', 'my server'])('lets the configured server "%s" win', (name) => {
    expect(mergePluginServers({ [name]: options }, { my_server: options })).toEqual({
      servers: { [name]: options },
      skipped: ['my_server'],
    });
  });

  it('does not take an inherited member for a configured server', () => {
    expect(mergePluginServers({}, { toString: options }).skipped).toEqual([]);
  });
});
