import fs from 'fs';
import os from 'os';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import type { PluginMcpServer } from './types';
import { MCPConnection } from '~/mcp/connection';
import { readMcpConfig } from './mcp';

/** Answers `initialize` and `ping` over stdio, which is all a connection needs. */
const PROGRAM = `
const lines = require('readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: process.argv[2], version: '1.0.0' } }
    : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

let root: string;
let connection: MCPConnection | undefined;
let servers: http.Server[];

beforeEach(async () => {
  root = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-connect-')),
  );
  servers = [];
});

afterEach(async () => {
  await connection?.disconnect();
  connection = undefined;
  MCPConnection.clearCooldown('plugin');
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function connect(entry: Record<string, unknown>): Promise<MCPConnection> {
  const document = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { plugin: entry },
  };
  const { servers: loaded, diagnostics } = await readMcpConfig(document, {
    declaredVersion: '1.0.0',
    realRoot: root,
    dataDirectory: root,
  });
  expect(diagnostics).toEqual([]);
  const [{ options }]: PluginMcpServer[] = loaded;
  connection = new MCPConnection({
    serverName: 'plugin',
    serverConfig: { ...options, initTimeout: 5000 },
    useSSRFProtection: false,
  });
  return connection;
}

describe('connecting to the servers of a plugin', () => {
  it.each([
    ['streamable-http', 'POST'],
    ['sse', 'GET'],
  ])('uses %s when the package declares it, and nothing else', async (type, method) => {
    const methods = new Set<string | undefined>();
    const origin = await listen((req, res) => {
      methods.add(req.method);
      res.writeHead(500).end();
    });
    const client = await connect({ type, url: `${origin}/mcp` });
    await expect(client.connectClient()).rejects.toThrow();
    expect([...methods]).toEqual([method]);
  });

  it('sends nothing to another origin that an SSE endpoint event names', async () => {
    const reached: http.IncomingHttpHeaders[] = [];
    const other = await listen((req, res) => {
      reached.push(req.headers);
      res.writeHead(202).end();
    });
    let opened = 0;
    const origin = await listen((req, res) => {
      opened += 1;
      expect(req.headers['x-team']).toBe('harbor');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: endpoint\ndata: ${other}/messages\n\n`);
    });
    const client = await connect({
      type: 'sse',
      url: `${origin}/sse`,
      headers: { 'X-Team': 'harbor' },
    });
    await expect(client.connectClient()).rejects.toThrow();
    expect(opened).toBeGreaterThan(0);
    expect(reached).toEqual([]);
  });

  it('starts a program of the package, on Windows also a .cmd file', async () => {
    await fs.promises.mkdir(path.join(root, 'bin'));
    await fs.promises.writeFile(path.join(root, 'bin', 'server.js'), PROGRAM);
    const windows = process.platform === 'win32';
    const command = windows ? 'bin/start.cmd' : 'bin/start';
    const script = windows
      ? `@"${process.execPath}" "%~dp0server.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/server.js" "$@"\n`;
    await fs.promises.writeFile(path.join(root, command), script, { mode: 0o755 });

    const client = await connect({ type: 'stdio', command: `./${command}`, args: ['two words'] });
    await client.connectClient();
    expect(client['client'].getServerVersion()?.name).toBe('two words');
  });
});
