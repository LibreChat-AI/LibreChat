import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  McpError,
  ErrorCode,
  EmptyResultSchema,
  PingRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ProgramError } from '~/mcp/programs/wire';
import { MCPConnection } from '~/mcp/connection';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

describe('MCPConnection ping responses', () => {
  let server: Server;
  let connection: MCPConnection;

  beforeEach(async () => {
    server = new Server({ name: 'ping-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    connection = new MCPConnection({
      serverName: 'ping-server',
      serverConfig: { type: 'streamable-http', url: 'http://localhost/mcp' },
      useSSRFProtection: false,
    });
    connection['transport'] = clientTransport;
    connection['patchTransportSend']();
    await connection['client'].connect(clientTransport);
    connection.emit('connectionChange', 'connected');
  });

  afterEach(async () => {
    await connection['client'].close();
    await server.close();
  });

  it('answers immediate and repeated server pings and keeps ordinary requests usable', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(
        server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 500 }),
      ).resolves.toEqual({});
    }
    await expect(connection.request({ method: 'tools/list', params: undefined })).resolves.toEqual({
      tools: [],
    });
    await expect(connection.isConnected()).resolves.toBe(true);
  });

  it('still falls back to advertised capabilities when client ping is unsupported', async () => {
    server.setRequestHandler(PingRequestSchema, async () => {
      throw new McpError(ErrorCode.MethodNotFound, 'Unsupported method: ping');
    });
    const listTools = jest.fn(async () => ({ tools: [] }));
    server.setRequestHandler(ListToolsRequestSchema, listTools);
    await expect(connection.isConnected()).resolves.toBe(true);
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it('still reports an ordinary client ping failure', async () => {
    server.setRequestHandler(PingRequestSchema, async () => {
      throw new McpError(ErrorCode.InternalError, 'Ping unavailable');
    });
    await expect(connection.isConnected()).resolves.toBe(false);
  });
});

describe('MCPConnection of a program', () => {
  it('is no longer connected once the program ended, and starts another one', async () => {
    const servers: Server[] = [];
    const startProgram = jest.fn(() => {
      const server = new Server(
        { name: 'program', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      const [near, far] = InMemoryTransport.createLinkedPair();
      servers.push(server);
      void server.connect(far);
      return near;
    });
    const connection = new MCPConnection({
      serverName: 'program',
      serverConfig: { type: 'stdio', command: 'program', args: [] },
      useSSRFProtection: false,
      startProgram,
    });

    await connection.connect();
    await expect(connection.isConnected()).resolves.toBe(true);
    await servers[0].close();
    await expect(connection.isConnected()).resolves.toBe(false);
    await connection.connect();
    await expect(connection.isConnected()).resolves.toBe(true);
    expect(startProgram).toHaveBeenCalledTimes(2);
    await connection.disconnect();
  });

  it.each([
    ['is tried again at once when only its place was away', 'program_unavailable', true],
    ['waits when it failed by itself too often', 'program_not_started', false],
  ] as const)('%s', async (_name, code, isTried) => {
    const serverName = `program-${code}`;
    const startProgram = jest.fn(() => {
      const [near] = InMemoryTransport.createLinkedPair();
      near.start = () => Promise.reject(new ProgramError(code, serverName, 'place'));
      return near;
    });
    const tries = mcpConfig.CB_MAX_CYCLES + mcpConfig.CB_MAX_FAILED_ROUNDS;
    for (let left = tries; left > 0; left--) {
      const connection = new MCPConnection({
        serverName,
        serverConfig: { type: 'stdio', command: 'program', args: [] },
        useSSRFProtection: false,
        startProgram,
      });
      await expect(connection.connectClient()).rejects.toThrow();
      await connection.dispose();
    }
    expect(startProgram.mock.calls.length === tries).toBe(isTried);
  });
});
