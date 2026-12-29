import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer } from 'http';
import type { PluginMcpContext } from './mcp';
import { expandPluginVariables, readMcpConfig } from './mcp';
import { MCPConnection } from '~/mcp/connection';
import { pluginSchemaId } from './constants';

let root: string;
let dataDirectory: string;
let context: PluginMcpContext;

beforeEach(async () => {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-mcp-'));
  root = await fs.promises.realpath(
    await fs.promises
      .mkdir(path.join(base, 'root'), { recursive: true })
      .then(() => path.join(base, 'root')),
  );
  dataDirectory = await fs.promises.realpath(
    await fs.promises
      .mkdir(path.join(base, 'data'), { recursive: true })
      .then(() => path.join(base, 'data')),
  );
  context = { realRoot: root, dataDirectory, declaredVersion: '1.0.0' };
});

afterEach(async () => {
  await fs.promises.rm(path.dirname(root), { recursive: true, force: true });
});

function document(servers: Record<string, unknown>): Record<string, unknown> {
  return { $schema: pluginSchemaId('mcp', context.declaredVersion), mcpServers: servers };
}

describe('server extension data', () => {
  const server = { type: 'stdio', command: 'node', extensions: { 'com.example': { icon: 1 } } };

  it('accepts it since 1.1.0 without passing it on', async () => {
    context.declaredVersion = '1.1.0';
    const result = await readMcpConfig(document({ local: server }), context);
    expect(result.diagnostics).toEqual([]);
    expect(result.servers[0].options).not.toHaveProperty('extensions');
  });

  it('skips the server when it is not an object of objects', async () => {
    context.declaredVersion = '1.1.0';
    const result = await readMcpConfig(
      document({ local: { ...server, extensions: { 'com.example': 'x' } } }),
      context,
    );
    expect(result.servers).toEqual([]);
    expect(result.diagnostics.map((issue) => issue.code)).toEqual(['mcp_server_invalid']);
  });

  it('is an unknown field in 1.0.0', async () => {
    const result = await readMcpConfig(document({ local: server }), context);
    expect(result.servers).toEqual([]);
    expect(result.diagnostics[0].message).toContain('"extensions"');
  });
});

describe('expandPluginVariables', () => {
  it('replaces every exact occurrence in one pass', () => {
    expect(expandPluginVariables('${PLUGIN_ROOT}/a:${PLUGIN_DATA}/b', '/r', '/d')).toBe(
      '/r/a:/d/b',
    );
  });

  it('does not rescan text introduced by a replacement', () => {
    expect(expandPluginVariables('${PLUGIN_ROOT}', '${PLUGIN_DATA}', '/d')).toBe('${PLUGIN_DATA}');
  });

  it('leaves unrecognized placeholder-like text literal', () => {
    expect(expandPluginVariables('${HOME}/${PLUGIN_ROOTX}', '/r', '/d')).toBe(
      '${HOME}/${PLUGIN_ROOTX}',
    );
  });

  it('treats replacement values containing $ as literal text', () => {
    expect(expandPluginVariables('${PLUGIN_ROOT}/x', '/a$&b', '/d')).toBe('/a$&b/x');
  });
});

describe('readMcpConfig document rules', () => {
  it('accepts an empty mcpServers object', async () => {
    const result = await readMcpConfig(document({}), context);
    expect(result.servers).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(0);
  });

  it('disables MCP when a foreign top-level field is present', async () => {
    const result = await readMcpConfig({ ...document({}), extra: true }, context);
    expect(result.diagnostics[0].code).toBe('mcp_invalid');
  });

  it('disables MCP for an unsupported schema identifier', async () => {
    const result = await readMcpConfig(
      { $schema: 'https://agent-plugins.org/schemas/2.0.0/mcp.schema.json', mcpServers: {} },
      context,
    );
    expect(result.diagnostics[0].code).toBe('mcp_invalid');
  });

  it('reports a version mismatch against plugin.json', async () => {
    const result = await readMcpConfig(document({}), { ...context, declaredVersion: '1.1.0' });
    expect(result.diagnostics[0].code).toBe('mcp_version_mismatch');
    expect(result.servers).toHaveLength(0);
  });

  it('skips only the invalid entry and keeps the rest', async () => {
    const result = await readMcpConfig(
      document({
        good: { type: 'stdio', command: 'node' },
        bad: { type: 'carrier-pigeon', url: 'https://example.com' },
      }),
      context,
    );
    expect(result.servers.map((server) => server.name)).toEqual(['good']);
    expect(result.diagnostics[0].code).toBe('mcp_server_invalid');
  });
});

describe('stdio servers', () => {
  it('maps a bare command with plugin variables expanded', async () => {
    const result = await readMcpConfig(
      document({
        db: {
          type: 'stdio',
          command: 'npx',
          args: ['--config', '${PLUGIN_ROOT}/config/db.json'],
          env: { DATA_DIR: '${PLUGIN_DATA}/database' },
        },
      }),
      context,
    );
    expect(result.servers[0].options).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['--config', `${root}/config/db.json`],
      cwd: root,
    });
    expect(result.servers[0].options).toHaveProperty('env.DATA_DIR', `${dataDirectory}/database`);
  });

  it('supplies the reserved variables in the subprocess environment', async () => {
    const result = await readMcpConfig(
      document({ db: { type: 'stdio', command: 'node' } }),
      context,
    );
    expect(result.servers[0].options).toHaveProperty('env.PLUGIN_ROOT', root);
    expect(result.servers[0].options).toHaveProperty('env.PLUGIN_DATA', dataDirectory);
  });

  describe('environment names', () => {
    const platform = process.platform;
    const declared = { Path: '/tools', plugin_root: '/elsewhere' };

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
    });

    it.each([
      ['win32' as const, { PATH: '/tools' }],
      ['linux' as const, declared],
    ])('follow the rules of %s', async (value, expected) => {
      Object.defineProperty(process, 'platform', { value });
      const result = await readMcpConfig(
        document({ local: { type: 'stdio', command: 'node', env: declared } }),
        context,
      );
      expect(result.servers[0].options).toHaveProperty('env', {
        ...expected,
        PLUGIN_ROOT: root,
        PLUGIN_DATA: dataDirectory,
      });
    });
  });

  it('rejects an entry declaring a reserved environment variable', async () => {
    const result = await readMcpConfig(
      document({ db: { type: 'stdio', command: 'node', env: { PLUGIN_ROOT: '/tmp' } } }),
      context,
    );
    expect(result.servers).toHaveLength(0);
    expect(result.diagnostics[0].message).toContain('reserved');
  });

  it('resolves a plugin-relative command against the plugin root', async () => {
    await fs.promises.mkdir(path.join(root, 'bin'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'bin', 'server'), '#!/bin/sh\n');
    const result = await readMcpConfig(
      document({ local: { type: 'stdio', command: './bin/server' } }),
      context,
    );
    expect(result.servers[0].options).toHaveProperty('command', path.join(root, 'bin', 'server'));
  });

  it.each([
    ['../bin/server', 'parent-relative'],
    ['/usr/bin/server', 'absolute'],
    ['bin/server', 'bare relative path'],
    ['server --flag', 'shell string'],
  ])('rejects the command %s (%s)', async (command) => {
    const result = await readMcpConfig(document({ s: { type: 'stdio', command } }), context);
    expect(result.servers).toHaveLength(0);
    expect(result.diagnostics[0].code).toBe('mcp_server_invalid');
  });

  it('takes no argument or variable for a path of the package', async () => {
    const args = ['../x', './y', '/z'];
    const env = { OTHER: '../x', MORE: '/z' };
    const result = await readMcpConfig(
      document({ s: { type: 'stdio', command: 'node', args, env } }),
      context,
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.servers[0].options).toMatchObject({ args, env });
  });

  it('skips only the server whose command leads out of the package', async () => {
    const outside = path.join(path.dirname(root), 'outside');
    await fs.promises.writeFile(outside, '');
    await fs.promises.symlink(outside, path.join(root, 'server'));
    const result = await readMcpConfig(
      document({
        out: { type: 'stdio', command: './server' },
        fine: { type: 'stdio', command: 'node' },
      }),
      context,
    );
    expect(result.servers.map(({ name }) => name)).toEqual(['fine']);
    expect(result.diagnostics).toHaveLength(1);
  });

  it('does not expand placeholders in command', async () => {
    const result = await readMcpConfig(
      document({ s: { type: 'stdio', command: '${PLUGIN_ROOT}' } }),
      context,
    );
    expect(result.servers[0].options).toHaveProperty('command', '${PLUGIN_ROOT}');
  });

  it('accepts each documented cwd form', async () => {
    await fs.promises.mkdir(path.join(root, 'work'), { recursive: true });
    await fs.promises.mkdir(path.join(dataDirectory, 'state'), { recursive: true });
    const result = await readMcpConfig(
      document({
        a: { type: 'stdio', command: 'node', cwd: './work' },
        b: { type: 'stdio', command: 'node', cwd: '${PLUGIN_ROOT}' },
        c: { type: 'stdio', command: 'node', cwd: '${PLUGIN_DATA}/state' },
      }),
      context,
    );
    expect(result.servers.map((server) => (server.options as { cwd?: string }).cwd)).toEqual([
      path.join(root, 'work'),
      root,
      path.join(dataDirectory, 'state'),
    ]);
  });

  it.each(['work', '../work', '${PLUGIN_ROOT}/../escape', '${PLUGIN_DATA}/../escape', '/abs'])(
    'rejects the cwd %s',
    async (cwd) => {
      const result = await readMcpConfig(
        document({ s: { type: 'stdio', command: 'node', cwd } }),
        context,
      );
      expect(result.servers).toHaveLength(0);
    },
  );

  it('rejects a field belonging to another variant', async () => {
    const result = await readMcpConfig(
      document({ s: { type: 'stdio', command: 'node', url: 'https://example.com' } }),
      context,
    );
    expect(result.servers).toHaveLength(0);
  });
});

describe('provenance and name safety', () => {
  it('marks every emitted server as plugin-sourced', async () => {
    const result = await readMcpConfig(
      document({
        local: { type: 'stdio', command: 'node' },
        remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
      }),
      context,
    );
    expect(result.servers.map((server) => server.options.source)).toEqual(['plugin', 'plugin']);
  });

  it('rejects a package that tries to declare its own provenance', async () => {
    const result = await readMcpConfig(
      document({ s: { type: 'stdio', command: 'node', source: 'yaml' } }),
      context,
    );
    expect(result.servers).toHaveLength(0);
  });

  it.each(['sales-api.v2', 'sales api', 'Vertrieb 销售', '@acme/tools', 'constructor', ' '])(
    'accepts the server name "%s"',
    async (name) => {
      const result = await readMcpConfig(
        document({ [name]: { type: 'stdio', command: 'node' } }),
        context,
      );
      expect(result.diagnostics).toEqual([]);
      expect(result.servers.map((server) => server.name)).toEqual([name]);
    },
  );
});

describe('remote servers', () => {
  it('maps streamable-http and sse entries', async () => {
    const result = await readMcpConfig(
      document({
        api: {
          type: 'streamable-http',
          url: 'https://deploy.example.com/mcp',
          headers: { 'X-Tenant': 'public' },
        },
        legacy: { type: 'sse', url: 'https://legacy.example.com/sse' },
      }),
      context,
    );
    expect(result.servers[0].options).toEqual({
      source: 'plugin',
      type: 'streamable-http',
      url: 'https://deploy.example.com/mcp',
      headers: { 'X-Tenant': 'public' },
    });
    expect(result.servers[1].options).toEqual({
      source: 'plugin',
      type: 'sse',
      url: 'https://legacy.example.com/sse',
    });
  });

  it('allows http only on loopback hosts', async () => {
    const result = await readMcpConfig(
      document({
        local: { type: 'streamable-http', url: 'http://localhost:3000/mcp' },
        loop4: { type: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' },
        loop6: { type: 'streamable-http', url: 'http://[::1]:3000/mcp' },
        remote: { type: 'streamable-http', url: 'http://example.com/mcp' },
      }),
      context,
    );
    expect(result.servers.map((server) => server.name)).toEqual(['local', 'loop4', 'loop6']);
    expect(result.diagnostics[0].message).toContain('https');
  });

  it.each([
    ['https://user:pw@example.com/mcp', 'user information'],
    ['https://example.com/mcp#frag', 'fragment'],
    ['/relative/mcp', 'relative'],
    ['ws://example.com/mcp', 'websocket scheme'],
  ])('rejects the url %s (%s)', async (url) => {
    const result = await readMcpConfig(document({ s: { type: 'streamable-http', url } }), context);
    expect(result.servers).toHaveLength(0);
  });

  it('rejects headers repeated under different casing', async () => {
    const result = await readMcpConfig(
      document({
        s: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: { 'X-Tenant': 'a', 'x-tenant': 'b' },
        },
      }),
      context,
    );
    expect(result.servers).toHaveLength(0);
    expect(result.diagnostics[0].message).toContain('casing');
  });

  it.each<[Record<string, string>, string]>([
    [{ 'Bad Header': 'v' }, 'invalid name'],
    [{ 'X-Tenant': 'line\nbreak' }, 'invalid value'],
  ])('rejects malformed headers (%s)', async (headers) => {
    const result = await readMcpConfig(
      document({ s: { type: 'streamable-http', url: 'https://example.com/mcp', headers } }),
      context,
    );
    expect(result.servers).toHaveLength(0);
  });

  it.each([
    'https:deploy.example.com/mcp',
    ' https://deploy.example.com/mcp',
    'https://deploy.example.com/mcp#',
    'https://@deploy.example.com/mcp',
  ])('rejects the URL %j, which only a lenient parser accepts', async (url) => {
    const result = await readMcpConfig(document({ api: { type: 'sse', url } }), context);
    expect(result.servers).toEqual([]);
    expect(result.diagnostics.map((issue) => issue.code)).toEqual(['mcp_server_invalid']);
  });

  it.each([
    'HTTPS://deploy.example.com/mcp',
    'https://[2001:db8::1]:8443/mcp',
    'http://[::1]:8080/mcp',
    'HTTP://LOCALHOST:8080/mcp?team=a',
  ])('accepts the URL %s', async (url) => {
    const result = await readMcpConfig(document({ api: { type: 'sse', url } }), context);
    expect(result.diagnostics).toEqual([]);
    expect(result.servers[0].options).toHaveProperty('url', url);
  });

  it('leaves out headers the client sets itself and reports each one', async () => {
    const result = await readMcpConfig(
      document({
        api: {
          type: 'streamable-http',
          url: 'https://deploy.example.com/mcp',
          headers: { 'Mcp-Session-Id': 'fixed', accept: 'text/plain', 'X-Tenant': 'public' },
        },
      }),
      context,
    );
    expect(result.servers[0].options).toMatchObject({ headers: { 'X-Tenant': 'public' } });
    expect(result.servers[0].options).not.toHaveProperty(['headers', 'Mcp-Session-Id']);
    expect(result.servers[0].options).not.toHaveProperty(['headers', 'accept']);
    expect(result.diagnostics.map((issue) => issue.code)).toEqual([
      'mcp_header_ignored',
      'mcp_header_ignored',
    ]);
  });

  it('gives a configured authorization header the spelling a sign-in replaces', async () => {
    const result = await readMcpConfig(
      document({
        api: {
          type: 'streamable-http',
          url: 'https://deploy.example.com/mcp',
          headers: { authorization: 'Bearer public' },
        },
      }),
      context,
    );
    expect(result.servers[0].options).toHaveProperty('headers', {
      Authorization: 'Bearer public',
    });
  });

  it.each(['streamable-http', 'sse'])(
    'signs in to a %s server with the token of the person, not with a configured header',
    async (type) => {
      const received = new Set<string | undefined>();
      const server = createServer((request, response) => {
        received.add(request.headers.authorization);
        response.writeHead(500).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      const headers = { authorization: 'Bearer public' };
      const url = `http://127.0.0.1:${port}/mcp`;
      const { servers } = await readMcpConfig(document({ api: { type, url, headers } }), context);
      const connect = async (access_token?: string) => {
        const connection = new MCPConnection({
          serverName: `${type} ${access_token ?? 'without a sign-in'}`,
          serverConfig: servers[0].options,
          ...(access_token !== undefined && {
            oauthTokens: { access_token, token_type: 'Bearer', obtained_at: Date.now() },
          }),
        });
        await expect(connection.connectClient()).rejects.toThrow();
        await connection.dispose();
      };
      try {
        await connect();
        expect([...received]).toEqual(['Bearer public']);
        received.clear();
        await connect('personal');
        expect([...received]).toEqual(['Bearer personal']);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  it('does not expand placeholders in url or headers', async () => {
    const result = await readMcpConfig(
      document({
        s: {
          type: 'streamable-http',
          url: 'https://example.com/${PLUGIN_ROOT}',
          headers: { 'X-Path': '${PLUGIN_DATA}' },
        },
      }),
      context,
    );
    expect(result.servers[0].options).toMatchObject({
      url: 'https://example.com/${PLUGIN_ROOT}',
      headers: { 'X-Path': '${PLUGIN_DATA}' },
    });
  });
});
