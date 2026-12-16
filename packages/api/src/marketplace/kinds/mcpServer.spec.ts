import { ListingErrorCodes } from 'librechat-data-provider';
import type { MCPServerPayload, ListingMCPSource } from './mcpServer';
import {
  createMCPServerKind,
  checkPayloadHosts,
  mcpServerCapabilities,
  projectMCPServer,
} from './mcpServer';

const SECRETS = [
  'sk-admin-0123456789abcdefghij',
  'oauth-client-secret-value',
  'literal-header-token',
  'user-supplied-key-value',
];

/** A server with a credential in every slot a stored config can hold one. */
const loaded: ListingMCPSource = {
  serverName: 'tracker',
  config: {
    type: 'streamable-http',
    url: 'https://mcp.tracker.example.com/mcp',
    title: 'Tracker',
    description: 'Issues and sprints',
    apiKey: { source: 'user', authorization_type: 'bearer' },
    oauth: {
      authorization_url: 'https://auth.tracker.example.com/authorize',
      token_url: 'https://auth.tracker.example.com/token',
      client_id: 'tracker-client',
    },
    headers: { Authorization: 'Bearer {{MCP_API_KEY}}' },
  },
};

describe('projectMCPServer', () => {
  it('previews only original tool names from the connected publisher and refuses a missing catalog', async () => {
    const kind = createMCPServerKind({
      findMCPServerByObjectId: async () => ({
        ...loaded,
        config: { ...loaded.config, oauth: undefined, url: 'https://93.184.216.34/mcp' },
      }),
      getMCPManager: () => ({
        getServerToolFunctions: async (userId, serverName) =>
          userId === 'publisher' && serverName === 'tracker'
            ? {
                search_mcp_tracker: { serverToolName: 'tracker_search', description: SECRETS[0] },
                list_mcp_tracker: {},
              }
            : null,
      }),
    });
    const load = (id: string) =>
      kind.load({ req: { user: { id } } as never, limits: {} as never }, 'source');
    const result = await load('publisher');
    expect(result).toMatchObject({
      ok: true,
      value: { payload: { tools: ['list', 'tracker_search'] } },
    });
    expect(JSON.stringify(result)).not.toContain(SECRETS[0]);
    expect(await load('disconnected')).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.CATALOG_REQUIRED },
    });
  });

  it('carries no author credential and keeps the id of a public OAuth client', () => {
    const withKey = {
      ...loaded,
      config: {
        ...loaded.config,
        apiKey: { ...loaded.config?.apiKey, key: SECRETS[0] },
        customUserVars: { MCP_API_KEY: { value: SECRETS[3] } },
      },
    } as ListingMCPSource;
    const result = projectMCPServer(withKey);
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result.ok ? result.value.payload : null);
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('tracker-client');
  });

  it.each([
    ['a stdio server', { type: 'stdio' }, ListingErrorCodes.TRANSPORT_UNSUPPORTED, 'type'],
    ['a websocket server', { type: 'websocket' }, ListingErrorCodes.TRANSPORT_UNSUPPORTED, 'type'],
    [
      'an admin-held key',
      { apiKey: { source: 'admin', authorization_type: 'bearer' } },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'apiKey.source',
    ],
    [
      'a literal header',
      { headers: { 'X-Team-Token': SECRETS[2] } },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'headers.X-Team-Token',
    ],
    [
      'a request header',
      { requestHeaders: { 'X-Team': '{{TEAM}}' } },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'requestHeaders',
    ],
    ['on-behalf-of tokens', { obo: { enabled: true } }, ListingErrorCodes.FIELD_UNSUPPORTED, 'obo'],
    [
      'a confidential OAuth client',
      { oauth: { client_id: 'publisher-client', client_secret: 'publisher-secret' } },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'oauth.client_secret',
    ],
    [
      'a user variable in the URL',
      { url: 'https://mcp.example.com/mcp?team={{TEAM}}' },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'url',
    ],
    [
      'a user variable in an OAuth field',
      { oauth: { client_id: '{{MY_CLIENT_ID}}' } },
      ListingErrorCodes.FIELD_UNSUPPORTED,
      'oauth.client_id',
    ],
    [
      'a random token in the URL path',
      { url: 'https://mcp.example.com/k7Qx9Zp2LmV4nB8wR3tY6uH1cF5dS0aGj/mcp' },
      ListingErrorCodes.SECRET_DETECTED,
      'url',
    ],
    [
      'a random token in a URL query value',
      { url: 'https://mcp.example.com/mcp?session=k7Qx9Zp2LmV4nB8wR3tY6uH1cF5dS0aGj' },
      ListingErrorCodes.SECRET_DETECTED,
      'url',
    ],
    [
      'a key in the URL',
      { url: 'https://mcp.example.com/mcp?api_key=publisher-secret' },
      ListingErrorCodes.SECRET_DETECTED,
      'url',
    ],
  ])('refuses %s with the field path', (_name, change, code, path) => {
    const result = projectMCPServer({ ...loaded, config: { ...loaded.config, ...change } });
    expect(result).toEqual({ ok: false, error: { code, path } });
  });

  it('lists the server host, the OAuth host and the need for credentials', () => {
    const result = projectMCPServer(loaded);
    const payload = (result.ok ? result.value.payload : {}) as MCPServerPayload;
    expect(mcpServerCapabilities(payload).sort()).toEqual([
      'needsCredentials',
      'network:https://mcp.tracker.example.com/mcp',
      'oauth:https://auth.tracker.example.com/authorize',
      'oauth:https://auth.tracker.example.com/token',
    ]);
  });

  it('lists a different scheme, port or path as a different endpoint', () => {
    const base: MCPServerPayload = {
      type: 'streamable-http',
      url: 'https://mcp.tracker.example.com/mcp',
      title: 'Tracker',
    };
    const known = new Set(mcpServerCapabilities(base));
    for (const url of [
      'http://mcp.tracker.example.com/mcp',
      'https://mcp.tracker.example.com:8443/mcp',
      'https://mcp.tracker.example.com/other',
    ]) {
      expect(mcpServerCapabilities({ ...base, url }).some((entry) => !known.has(entry))).toBe(true);
    }
  });
});

describe('OAuth domain check', () => {
  const base: MCPServerPayload = {
    type: 'streamable-http',
    url: 'https://mcp.tracker.example.com/mcp',
    title: 'Tracker',
  };
  const flagged = (url: string, oauthUrl: string) =>
    mcpServerCapabilities({ ...base, url, oauth: { token_url: oauthUrl } }).filter((capability) =>
      capability.startsWith('oauthMismatch:'),
    );

  it('flags an OAuth host on another registrable domain, an IP or an unparseable server host', () => {
    expect(flagged(base.url, 'https://login.evil.example.org/token')).toEqual([
      'oauthMismatch:login.evil.example.org',
    ]);
    expect(flagged('http://10.0.0.5/mcp', 'http://10.0.0.5/token')).toEqual([
      'oauthMismatch:10.0.0.5',
    ]);
  });

  it('treats tenants of a shared hosting suffix as different domains', () => {
    expect(flagged('https://a.github.io/mcp', 'https://b.github.io/token')).toHaveLength(1);
  });

  it('leaves a sibling subdomain of the same registrable domain alone', () => {
    expect(flagged(base.url, 'https://auth.tracker.example.com/token')).toEqual([]);
    expect(flagged('https://a.example.co.uk/mcp', 'https://b.example.co.uk/token')).toEqual([]);
    expect(flagged('https://a.example.co.uk/mcp', 'https://b.other.co.uk/token')).toHaveLength(1);
  });
});

describe('checkPayloadHosts', () => {
  const payload: MCPServerPayload = {
    type: 'streamable-http',
    url: 'https://mcp.tracker.example.com/mcp',
    title: 'Tracker',
    oauth: { token_url: 'https://auth.tracker.example.com/token' },
  };

  it('refuses a host that does not resolve, naming the field', async () => {
    const refused = await checkPayloadHosts(payload, {}, async (host) => {
      if (host.startsWith('auth.')) {
        throw new Error('ENOTFOUND');
      }
    });
    expect(refused).toEqual({
      code: ListingErrorCodes.HOST_UNRESOLVED,
      path: 'oauth.token_url',
    });
  });

  it('refuses a private address and a host outside the allowed domains', async () => {
    const internal = { ...payload, url: 'http://127.0.0.1:8080/mcp', oauth: undefined };
    expect(await checkPayloadHosts(internal, {}, async () => undefined)).toEqual({
      code: ListingErrorCodes.HOST_UNRESOLVED,
      path: 'url',
    });
    expect(
      await checkPayloadHosts(payload, { allowedDomains: ['other.example.org'] }, async () => [
        { address: '93.184.216.34', family: 4 },
      ]),
    ).toEqual({ code: ListingErrorCodes.HOST_UNRESOLVED, path: 'url' });
  });
});
