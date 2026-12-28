import * as http from 'http';
import { randomUUID } from 'crypto';
import { WebSocketServer } from 'ws';
import { logger } from '@librechat/data-schemas';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { MCPOptions } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { getMCPConnectFailureReason } from '~/mcp/reinitialize';
import { assertCredentialHosts } from '~/mcp/hosts';
import { MCPManager } from '~/mcp/MCPManager';

interface TestServer {
  host: string;
  requests: { url: string; headers: http.IncomingHttpHeaders }[];
  close: () => Promise<void>;
}

function createMcp(): McpServer {
  const mcp = new McpServer({ name: 'hosts-test', version: '0.0.1' });
  mcp.tool('ping', 'Answers', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return mcp;
}

/** One server that speaks every remote transport and records what it receives. */
async function startServer(): Promise<TestServer> {
  const requests: TestServer['requests'] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const streams = new Map<string, SSEServerTransport>();
  const server = http.createServer(async (req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      streams.set(transport.sessionId, transport);
      await createMcp().connect(transport);
      return;
    }
    if (url.pathname === '/messages') {
      await streams.get(url.searchParams.get('sessionId') ?? '')?.handlePostMessage(req, res);
      return;
    }
    const known = sessions.get(String(req.headers['mcp-session-id']));
    const transport =
      known ?? new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    if (!known) await createMcp().connect(transport);
    await transport.handleRequest(req, res);
    if (transport.sessionId) sessions.set(transport.sessionId, transport);
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (_socket, req) =>
    requests.push({ url: req.url ?? '', headers: req.headers }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      sockets.clients.forEach((socket) => socket.terminate());
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const KEY = 'deployment-key';
const HOST = { HOST: { title: 'Host', description: '' } };
const apiKey = { source: 'admin', authorization_type: 'bearer', key: KEY };
const user = { id: 'hosts-user', role: 'USER' } as unknown as IUser;
const tokens = { access_token: 'token', refresh_token: 'token', expires_at: 4102444800 };
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;

describe('hosts that receive the deployment credentials', () => {
  let server: TestServer;
  let manager: MCPManager;
  let allowedDomains: string[] | null;

  beforeEach(async () => {
    process.env.HOSTS_TEST_KEY = KEY;
    server = await startServer();
    allowedDomains = null;
    manager = new MCPManager();
    manager.appConnections = {
      has: async () => false,
      getConnectionCount: () => 0,
    } as unknown as ConnectionsRepository;
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      getServerConfig: async () => createConfig({ apiKey }),
      resolveAllowlists: async () => ({
        allowedDomains,
        allowedAddresses: [server.host],
        useSSRFProtection: true,
      }),
    } as unknown as MCPServersRegistry);
  });

  afterEach(async () => {
    delete process.env.HOSTS_TEST_KEY;
    await manager.disconnectUserConnections(user.id);
    await server.close();
  });

  const createConfig = (config: Record<string, unknown>) =>
    ({
      type: 'streamable-http',
      url: 'http://{{HOST}}/mcp',
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 1000,
      customUserVars: HOST,
      ...config,
    }) as unknown as ParsedServerConfig;
  const call = (
    config: Record<string, unknown>,
    vars: Record<string, string> = {},
    options: Partial<Parameters<MCPManager['callTool']>[0]> = {},
  ) =>
    manager.callTool({
      user,
      flowManager,
      toolName: 'ping',
      provider: 'openai',
      serverName: `hosts-${randomUUID()}`,
      customUserVars: { HOST: server.host, ...vars },
      serverConfig: createConfig(config),
      ...options,
    });
  const receivedKey = () => JSON.stringify(server.requests).includes(KEY);

  it.each([
    ['admin apiKey', { apiKey }],
    ['headers', { headers: { 'X-Key': KEY } }],
    ['requestHeaders', { requestHeaders: { 'X-Key': KEY } }],
    ['a header from the environment', { headers: { 'X-Key': '${HOSTS_TEST_KEY}' } }],
    ['the URL query', { url: `http://{{HOST}}/mcp?key=${KEY}` }],
    ['SSE headers', { type: 'sse', url: 'http://{{HOST}}/sse', headers: { 'X-Key': KEY } }],
    ['a WebSocket URL', { type: 'websocket', url: `ws://{{HOST}}/?key=${KEY}` }],
  ])('keeps %s from a host only the user chose', async (_source, config) => {
    await expect(call(config)).rejects.toThrow('not allowed by the configured domain policy');
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ['USER_NAME', {}],
    ['OPENID_USER_NAME', { provider: 'openid', openidId: 'id', federatedTokens: tokens }],
    ['BODY_CONVERSATIONID', {}],
    ['GRAPH_ACCESS_TOKEN', { provider: 'openid', openidId: 'id', federatedTokens: tokens }],
  ])('needs a covered host when LIBRECHAT_%s sets it', async (name, identity) => {
    const connect = () =>
      call(
        { apiKey, url: `http://{{LIBRECHAT_${name}}}/mcp` },
        {},
        {
          user: { ...user, ...identity, name: server.host } as unknown as IUser,
          requestBody: { conversationId: server.host, messageId: 'message' },
          graphTokenResolver: async () => ({
            access_token: server.host,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: '',
          }),
        },
      );
    await expect(connect()).rejects.toThrow('not allowed by the configured domain policy');
    expect(server.requests).toHaveLength(0);
    allowedDomains = ['127.0.0.1'];
    await connect();
    expect(receivedKey()).toBe(true);
  });

  it('applies to tool discovery, and logs the server and the setting only', async () => {
    const warn = jest.spyOn(logger, 'warn');
    await expect(
      manager.discoverServerTools({
        user,
        flowManager,
        serverName: 'crm',
        customUserVars: { HOST: server.host },
      }),
    ).rejects.toThrow('not allowed by the configured domain policy');
    expect(server.requests).toHaveLength(0);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('[MCP][crm]');
    expect(logged).toContain('mcpSettings.allowedDomains');
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain(server.host);
  });

  it.each([
    [
      'its own credential',
      { headers: { Authorization: 'Bearer {{TOKEN}}', 'X-Readonly': 'true' } },
    ],
    ['no credential', { url: 'http://{{HOST}}/mcp?transport=json' }],
  ])('connects a user who sends %s', async (_name, config) => {
    await call(config, { TOKEN: 'own-token' });
    expect(server.requests.length).toBeGreaterThan(0);
  });

  it('sends the credential to a fixed host with a variable in its path', async () => {
    await call({ url: `http://${server.host}/mcp/{{PATH}}`, apiKey }, { PATH: '@other.example/' });
    expect(receivedKey()).toBe(true);
  });
});

describe('assertCredentialHosts', () => {
  it('reads as a failed connection, not as a sign-in or a rejected value', () => {
    let error: unknown;
    try {
      check('https://{{HOST}}/mcp', 'other.example');
    } catch (refusal) {
      error = refusal;
    }
    const serverConfig = { requiresOAuth: false } as ParsedServerConfig;
    expect(getMCPConnectFailureReason({ error, serverConfig, oauthRequired: false })).toBe(
      'initialization_failed',
    );
  });

  const check = (
    url: string,
    value: string,
    rules: string[] | null = ['*.vendor.example'],
    config: Record<string, unknown> = { apiKey },
  ) =>
    assertCredentialHosts({
      serverName: 'crm',
      allowedDomains: rules,
      definition: { type: 'streamable-http', url, ...config } as unknown as MCPOptions,
      destinations: { url: url.replace('{{HOST}}', () => value) },
    });

  it.each([
    ['https://{{HOST}}/mcp', 'team.vendor.example'],
    ['https://{{HOST}}/mcp', 'TEAM.Vendor.Example:8443'],
    ['https://{{HOST}}/mcp', 'vendor.example'],
    ['https://{{HOST}}.vendor.example/mcp', 'team'],
    ['{{HOST}}/mcp', 'https://team.vendor.example'],
    ['{{HOST}}', 'https://team.vendor.example/mcp'],
  ])('covers %s with %s', (url, value) => {
    expect(() => check(url, value)).not.toThrow();
  });

  it.each([
    ['https://{{HOST}}/mcp', 'vendor.example.other.example'],
    ['https://{{HOST}}/mcp', 'team.vendor.example@other.example'],
    ['https://{{HOST}}/mcp', 'team.vendor.example.'],
    ['https://{{HOST}}/mcp', 'team.vendor.ex\u0430mple'],
    ['https://{{HOST}}/mcp', 'other.example\\.vendor.example'],
    ['https://{{HOST}}.vendor.example/mcp', 'x@other.example/'],
    ['https://{{HOST}}.vendor.example/mcp', 'other.example#'],
    ['https://{{HOST}}.vendor.example/mcp', 'other%2Eexample%2F'],
    ['https://team.vendor.example{{HOST}}/mcp', '.other.example'],
    ['https://\t/{{HOST}}/mcp', 'other.example'],
    ['{{HOST}}/mcp', 'https://other.example'],
  ])('does not cover %s with %s', (url, value) => {
    expect(() => check(url, value)).toThrow('not allowed by the configured domain policy');
  });

  it('counts values filled in per user or per request, not the environment or the user and agent ids', () => {
    process.env.HOSTS_TEST_HOST = 'other.example';
    const run = (host: string) => () => check(`https://${host}/mcp`, '');
    for (const name of ['USER_USERNAME', 'BODY_MESSAGEID', 'OPENID_USER_ID']) {
      expect(run(`{{LIBRECHAT_${name}}}`)).toThrow('not allowed by the configured domain policy');
    }
    expect(run('${HOSTS_TEST_HOST}')).not.toThrow();
    for (const id of ['{{LIBRECHAT_USER_ID}}', '{{LIBRECHAT_AGENT_ID}}']) {
      expect(run(`${id}.other.example`)).not.toThrow();
      expect(run(`${id}.{{HOST}}`)).toThrow();
    }
    delete process.env.HOSTS_TEST_HOST;
  });

  it('follows the scheme and port of a rule', () => {
    const url = 'https://{{HOST}}/mcp';
    const rules = ['https://team.vendor.example:8443'];
    expect(() => check(url, 'team.vendor.example:8443', rules)).not.toThrow();
    expect(() => check(url, 'team.vendor.example:9443', rules)).toThrow();
    expect(() => check(url, 'team.vendor.example', ['team.vendor.example:80'])).toThrow();
  });

  it.each([
    ['https', '443'],
    ['http', '80'],
  ])('reads the default %s port in a rule and in a URL', (scheme, port) => {
    const url = `${scheme}://{{HOST}}/mcp`;
    const rules = [`${scheme}://team.vendor.example:${port}`];
    expect(() => check(url, `team.vendor.example:${port}`, rules)).not.toThrow();
    expect(() => check(url, 'team.vendor.example', rules)).not.toThrow();
    expect(() => check(url, 'team.vendor.example:8443', rules)).toThrow();
    const other = scheme === 'https' ? 'http' : 'https';
    expect(() => check(`${other}://{{HOST}}/mcp`, 'team.vendor.example', rules)).toThrow();
    expect(() => check(url, 'team.vendor.example', [`team.vendor.example:${port}`])).not.toThrow();
  });

  it.each([
    ['token_url', { client_secret: KEY }, true],
    ['revocation_endpoint', { client_secret: KEY }, true],
    ['token_url', { client_secret: '{{SECRET}}' }, false],
  ])('decides on oauth.%s for %j', (field, secret, refused) => {
    const run = () =>
      assertCredentialHosts({
        serverName: 'crm',
        definition: {
          type: 'streamable-http',
          url: 'https://{{HOST}}/mcp',
          oauth: { client_id: 'client', ...secret, [field]: 'https://{{HOST}}/oauth' },
        } as unknown as MCPOptions,
        destinations: {
          url: 'https://team.other.example/mcp',
          oauth: { [field]: 'https://team.other.example/oauth' },
        },
      });
    if (refused) {
      expect(run).toThrow('not allowed by the configured domain policy');
    } else {
      expect(run).not.toThrow();
    }
  });

  it.each([
    [
      { apiKey: { ...apiKey, authorization_type: 'custom', custom_header: 'X-Pin', key: '1234' } },
      true,
    ],
    [{ headers: { 'X-Api-Key': '1234' } }, true],
    [{ headers: { 'X-Page-Size': '1234', 'X-Version': '2024-01-01' } }, false],
    [{ apiKey: undefined, url: 'https://{{HOST}}/mcp?api%5Fk%65y=1234' }, true],
    [{ apiKey: undefined, url: 'https://{{HOST}}/mcp?page=1234&token={{TOKEN}}' }, false],
  ])('tells a short credential from a setting in %j', (config, refused) => {
    const run = () => check('https://{{HOST}}/mcp', 'other.example', undefined, config);
    if (refused) {
      expect(run).toThrow('not allowed by the configured domain policy');
    } else {
      expect(run).not.toThrow();
    }
  });

  it('sends oauth_headers to covered hosts only', () => {
    const config = { oauth_headers: { 'X-Gateway': KEY } };
    expect(() =>
      check('https://{{HOST}}/mcp', 'team.vendor.example', undefined, config),
    ).not.toThrow();
    expect(() => check('https://{{HOST}}/mcp', 'other.example', undefined, config)).toThrow();
  });
});
