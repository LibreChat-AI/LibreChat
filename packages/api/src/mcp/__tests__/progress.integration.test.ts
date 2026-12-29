import * as http from 'http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ProgressCallback } from '@modelcontextprotocol/client';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  getTenantId: jest.fn(() => undefined),
  tenantStorage: {
    getStore: jest.fn(() => undefined),
    run: jest.fn((_context: object, fn: () => unknown) => fn()),
  },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/auth/domain', () => ({ isMCPDomainAllowed: jest.fn(async () => true) }));

const TIMEOUT = 1000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A server whose tool works for `ms` and reports progress every `every` ms, if it is given. */
async function openServer(json = false, separate = json) {
  const cancelled: string[] = [];
  let stopped = 0;
  const server = new Server({ name: 'slow', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, ...extra }) => {
    const { ms, every } = params.arguments as { ms: number; every?: number };
    const end = Date.now() + ms;
    for (let progress = 1; Date.now() < end && !signal.aborted; progress++) {
      await pause(Math.min(every ?? 50, end - Date.now()));
      const progressToken = params._meta?.progressToken;
      if (every == null || progressToken == null || signal.aborted) continue;
      const notify = separate ? server.notification.bind(server) : extra.sendNotification;
      await notify({
        method: 'notifications/progress',
        params: { progressToken, progress },
      });
    }
    if (signal.aborted) stopped++;
    return { content: [{ type: 'text', text: 'finished' }] };
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => 'session',
    enableJsonResponse: json,
  });
  await server.connect(transport);
  const receive = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const { data } = CancelledNotificationSchema.safeParse(message);
    if (data) cancelled.push(String(data.params.reason));
    receive?.(message, extra);
  };
  const pending = new Set<http.ServerResponse>();
  const listener = http.createServer((req, res) => {
    if (req.method === 'POST') {
      pending.add(res);
      res.on('close', () => pending.delete(res));
    }
    void transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    cancelled,
    pending,
    stopped: () => stopped,
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      await server.close();
      listener.closeAllConnections();
      await new Promise((resolve) => listener.close(resolve));
    },
  };
}

const user = { id: 'mcp-progress-user', role: 'USER' } as unknown as IUser;

describe('MCPManager.callTool with a slow tool (real MCP SDK)', () => {
  let server: Awaited<ReturnType<typeof openServer>>;
  let manager: MCPManager;

  beforeEach(async () => {
    server = await openServer();
    manager = new MCPManager();
    manager.appConnections = {
      has: jest.fn(async () => false),
      getConnectionCount: jest.fn(() => 0),
      getPooledConnection: jest.fn(() => undefined),
    } as unknown as ConnectionsRepository;
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn(async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      })),
    } as unknown as MCPServersRegistry);
  });

  afterEach(async () => {
    await manager.disconnectUserConnections(user.id);
    MCPConnection.clearCooldown('slow');
    jest.restoreAllMocks();
    await server.close();
  });

  const call = (
    toolArguments: { ms: number; every?: number },
    settings: Partial<ParsedServerConfig> = {},
    onprogress?: ProgressCallback,
  ) => {
    const serverConfig: ParsedServerConfig = {
      type: 'streamable-http',
      url: server.url,
      source: 'yaml',
      requiresOAuth: false,
      timeout: TIMEOUT,
      ...settings,
    } as ParsedServerConfig;
    return manager.callTool({
      user,
      serverConfig,
      serverName: 'slow',
      toolName: 'work',
      provider: 'openai',
      toolArguments,
      options: { onprogress },
      flowManager: {} as FlowStateManager<MCPOAuthTokens | null>,
    });
  };

  it('waits longer than the timeout while the tool reports progress', async () => {
    const [text] = await call({ ms: 2 * TIMEOUT, every: 100 });
    expect(text).toBe('finished');
    expect(server.cancelled).toEqual([]);
  });

  it.each([true, false])('waits while progress arrives on GET (JSON: %s)', async (json) => {
    await server.close();
    server = await openServer(json, true);
    const [text] = await call({ ms: 2 * TIMEOUT, every: 150 }, { maxTimeout: 4 * TIMEOUT });
    expect(text).toBe('finished');
  });

  it('passes on what the tool reports, and still waits for it', async () => {
    const reports: unknown[] = [];
    const [text] = await call({ ms: 2 * TIMEOUT, every: 200 }, {}, (report) =>
      reports.push(report),
    );
    expect(text).toBe('finished');
    expect(reports.slice(0, 2)).toEqual([{ progress: 1 }, { progress: 2 }]);
  });

  it.each([false, true])('ends a silent tool at the timeout (JSON: %s)', async (json) => {
    if (json) {
      await server.close();
      server = await openServer(true);
    }
    await expect(call({ ms: 5 * TIMEOUT })).rejects.toThrow('Request timed out');
    await pause(200);
    expect(server.stopped()).toBe(1);
    expect(server.pending.size).toBe(0);
  });

  it('ends a tool that keeps reporting at `maxTimeout` and tells the server', async () => {
    const attempt = call({ ms: 10 * TIMEOUT, every: 100 }, { maxTimeout: 2 * TIMEOUT });
    await expect(attempt).rejects.toThrow('Maximum total timeout exceeded');
    await pause(200);
    expect(server.cancelled).toEqual([expect.stringContaining('Maximum total timeout exceeded')]);
    expect(server.stopped()).toBe(1);
  });

  it('never makes `maxTimeout` shorter than the timeout', async () => {
    const [text] = await call({ ms: TIMEOUT / 2 }, { maxTimeout: 1 });
    expect(text).toBe('finished');
  });

  it('sends nothing about a finished call once its limit has passed', async () => {
    await call({ ms: 1 }, { maxTimeout: 1 });
    await pause(TIMEOUT + 200);
    expect(server.cancelled).toEqual([]);
  });
});
