import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  Constants,
  isActionTool,
  splitMCPToolKey,
  normalizeServerName,
} from 'librechat-data-provider';
import type { PluginServerOptions } from './servers';
import type { StoredPackage } from './packages';
import { namePluginServer, readServers } from './servers';
import { generateServerNameFromTitle } from '~/mcp/utils';
import { processMCPEnv } from '~/utils/env';

const schema = (name: string) => `https://agent-plugins.org/schemas/1.1.0/${name}.schema.json`;
const stored: StoredPackage = {
  size: 1,
  number: 1,
  since: 1,
  before: 0,
  name: 'kit',
  fileCount: 2,
  checksum: '',
  owner: 'owner',
  createdBy: 'owner',
  pluginId: 'a-plugin',
  createdAt: new Date(0),
  storage: { source: 'local', filepath: '', userId: 'owner' },
  summary: { skills: [], servers: 1, hooks: 0 },
};

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-servers-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function read(mcpServers: Record<string, unknown>): Promise<PluginServerOptions[]> {
  const manifest = { $schema: schema('plugin'), name: 'kit' };
  await fs.writeFile(path.join(root, 'plugin.json'), JSON.stringify(manifest));
  const document = { $schema: schema('mcp'), mcpServers };
  await fs.writeFile(path.join(root, 'mcp.json'), JSON.stringify(document));
  return (await readServers(root, stored)).map(({ options }) => options);
}

describe('the servers of a package', () => {
  it('are only the remote ones', async () => {
    const url = 'https://docs.example.com/sse';
    const found = await read({
      docs: { type: 'sse', url },
      local: { type: 'stdio', command: 'node' },
    });
    expect(found).toEqual([
      {
        type: 'sse',
        url,
        title: 'kit docs',
        source: 'user',
        oauthPrompt: 'on_use',
        pluginId: 'a-plugin',
      },
    ]);
  });

  it('get nothing filled in, neither of the server nor of the person', async () => {
    process.env.PLUGIN_SERVER_SECRET = 'a secret';
    try {
      const headers = {
        'X-One': '${PLUGIN_SERVER_SECRET}',
        'X-Two': '{{LIBRECHAT_USER_EMAIL}}',
        'X-Three': '{{OWN_KEY}}',
      };
      const [options] = await read({
        docs: { type: 'streamable-http', url: 'https://docs.example.com/mcp', headers },
      });
      const sent = processMCPEnv({
        options,
        user: { id: 'person', email: 'person@example.com' },
        customUserVars: { OWN_KEY: 'a key of another server' },
      });
      expect(sent).toMatchObject({ headers });
    } finally {
      delete process.env.PLUGIN_SERVER_SECRET;
    }
  });

  it('take nothing from the package that only an operator may set', async () => {
    const more = { protocol: 'auto', proxy: 'http://proxy.example.com', source: 'yaml' };
    const url = 'https://docs.example.com/mcp';
    const found = await read({ docs: { type: 'streamable-http', url, ...more } });
    for (const options of found) {
      expect(options).toMatchObject({ source: 'user' });
      expect(options).not.toHaveProperty('protocol');
      expect(options).not.toHaveProperty('proxy');
    }
  });

  it('are left out when the address asks for a variable of the server', async () => {
    const url = 'https://docs.example.com/${PLUGIN_SERVER_SECRET}';
    expect(await read({ docs: { type: 'streamable-http', url } })).toEqual([]);
  });
});

describe('the name of such a server', () => {
  const docs = { name: 'docs', type: 'sse', url: 'https://docs.example.com' };

  it('says where it comes from and fits into the name of a tool', () => {
    expect(namePluginServer(stored, docs)).toMatch(/^kit-docs-_[0-9a-f]{16}$/);
    expect(namePluginServer({ ...stored, name: 'docs' }, docs)).toMatch(/^docs-_[0-9a-f]{16}$/);
    const long = namePluginServer(stored, { ...docs, name: 'My server_mcp_with a long name' });
    expect(long).toMatch(/^[a-zA-Z0-9-]{1,15}-_[0-9a-f]{16}$/);
    expect(namePluginServer(stored, { ...docs, name: '日本' })).toMatch(/^kit-_[0-9a-f]{16}$/);
  });

  it.each(['mcp', 'action', 'sys', 'oauth'])('is found again in the name of a tool: %s', (word) => {
    const name = namePluginServer({ ...stored, name: word }, { ...docs, name: word });
    const key = `search${Constants.mcp_delimiter}${name}`;
    expect(normalizeServerName(name)).toBe(name);
    expect(splitMCPToolKey(key)).toEqual(['search', name]);
    expect(key.split(Constants.mcp_delimiter)).toEqual(['search', name]);
    expect(isActionTool(key)).toBe(false);
  });

  it('is none that a person can give to a server', () => {
    const name = namePluginServer(stored, docs);
    expect(generateServerNameFromTitle(name)).not.toBe(name);
    expect(generateServerNameFromTitle(name)).not.toContain('_');
  });

  it('stands for one server of one plugin at one address with the same headers', () => {
    const names = [
      namePluginServer(stored, docs),
      namePluginServer(stored, { ...docs, name: 'docs ' }),
      namePluginServer(stored, { ...docs, url: 'https://docs.example.com/' }),
      namePluginServer(stored, { ...docs, type: 'streamable-http' }),
      namePluginServer({ ...stored, pluginId: 'another' }, docs),
      namePluginServer(stored, { ...docs, headers: { 'X-Project': 'one' } }),
      namePluginServer(stored, { ...docs, headers: { 'X-Project': 'two' } }),
    ];
    expect(new Set(names).size).toBe(names.length);
    const named = (headers: Record<string, string>) =>
      namePluginServer(stored, { ...docs, headers });
    expect(named({ a: '1', b: '2' })).toBe(named({ b: '2', a: '1' }));
  });
});
