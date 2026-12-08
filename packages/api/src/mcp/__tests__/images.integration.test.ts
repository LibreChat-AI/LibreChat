import { z } from 'zod';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { UploadedImageSource } from '~/mcp/images';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { getFreePort } from '~/mcp/__tests__/helpers/oauthTestServer';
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

jest.mock('~/auth/domain', () => ({
  isMCPDomainAllowed: jest.fn(async () => true),
}));

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000IHDR'),
]);
const dataUri = `data:image/png;base64,${png.toString('base64')}`;

async function createImageServer() {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const received: Array<Record<string, unknown>> = [];
  const httpServer = http.createServer(async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let transport = sessionId ? sessions.get(sessionId) : undefined;
    const isNew = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'image-server', version: '0.0.1' });
      mcp.tool(
        'describe',
        'Describes images',
        { prompt: z.string(), images: z.array(z.string()).optional() },
        async (args) => {
          received.push({ ...args });
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      );
      await mcp.connect(transport);
    }
    await transport.handleRequest(req, res);
    if (isNew && transport.sessionId) {
      const id = transport.sessionId;
      sessions.set(id, transport);
      transport.onclose = () => sessions.delete(id);
    }
  });
  const port = await getFreePort();
  await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    received,
    close: async () => {
      await Promise.all([...sessions.values()].map((t) => t.close().catch(() => undefined)));
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const user = { id: 'mcp-images-user', role: 'USER' } as unknown as IUser;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;
const files = [{ file_id: 'f1', type: 'image/png' }];

describe('MCPManager.callTool forwardUploadedImages (real MCP SDK)', () => {
  let server: Awaited<ReturnType<typeof createImageServer>>;
  let manager: MCPManager;
  let uploadedImages: UploadedImageSource;

  const call = (forwardUploadedImages?: ParsedServerConfig['forwardUploadedImages']) =>
    manager.callTool({
      user,
      serverName: 'image-server',
      serverConfig: {
        type: 'streamable-http',
        url: server.url,
        source: 'yaml',
        requiresOAuth: false,
        initTimeout: 2000,
        forwardUploadedImages,
      } as ParsedServerConfig,
      toolName: 'describe',
      provider: 'openai',
      toolArguments: { prompt: 'what is this?' },
      requestBody: { files },
      uploadedImages,
      flowManager,
    });

  beforeEach(async () => {
    server = await createImageServer();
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
    uploadedImages = {
      find: jest.fn(async () => [
        { file_id: 'f1', filename: 'f1.png', filepath: '/f1.png', type: 'image/png', height: 1 },
      ]),
      read: jest.fn(async () => png.toString('base64')),
    };
  });

  afterEach(async () => {
    await manager.disconnectUserConnections(user.id);
    MCPConnection.clearCooldown('image-server');
    jest.restoreAllMocks();
    await server.close();
  });

  it('sends no image bytes when the server has not opted in', async () => {
    await call();
    expect(server.received).toEqual([{ prompt: 'what is this?' }]);
    expect(uploadedImages.find).not.toHaveBeenCalled();
  });

  it('delivers the request images to the declared parameter when opted in', async () => {
    await call(true);
    expect(server.received).toEqual([{ prompt: 'what is this?', images: [dataUri] }]);
    expect(uploadedImages.find).toHaveBeenCalledWith(['f1'], user.id);
  });

  it('does not call the tool when an attached image cannot be read', async () => {
    (uploadedImages.read as jest.Mock).mockRejectedValue(new Error('storage down'));
    await expect(call(true)).rejects.toMatchObject({ code: 'read_failed' });
    expect(server.received).toEqual([]);
  });
});
