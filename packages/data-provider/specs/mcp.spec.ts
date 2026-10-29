import { inspect } from 'node:util';
import {
  MCPOptionsSchema,
  SSEOptionsSchema,
  StreamableHTTPOptionsSchema,
  MCPServerUserInputSchema,
  MCP_USER_INPUT_FIELDS,
  MAX_MCP_ICON_PATH_LENGTH,
} from '../src/mcp';

describe('OBO token exchange (RFC 8693)', () => {
  const server = (obo: unknown) =>
    MCPOptionsSchema.safeParse({ type: 'streamable-http', url: 'https://mcp.example/mcp', obo });

  it('accepts token exchange with an audience and no scopes', () => {
    expect(server({ grant_type: 'token-exchange', audience: 'mcp-server' }).success).toBe(true);
  });

  it('accepts token exchange with scopes and a resource', () => {
    const result = server({
      grant_type: 'token-exchange',
      audience: 'mcp-server',
      resource: 'https://mcp.example/mcp',
      scopes: 'openid profile',
    });
    expect(result.success).toBe(true);
  });

  it('rejects token exchange without an audience', () => {
    expect(server({ grant_type: 'token-exchange', scopes: 'openid' }).success).toBe(false);
  });

  it('rejects an audience without the token-exchange grant', () => {
    expect(server({ scopes: 'openid', audience: 'mcp-server' }).success).toBe(false);
  });

  it('still accepts the jwt-bearer form, explicit or implied', () => {
    expect(server({ scopes: 'api://id/Scope' }).success).toBe(true);
    expect(server({ scopes: 'api://id/Scope', grant_type: 'jwt-bearer' }).success).toBe(true);
  });

  it('keeps token exchange out of user-managed servers', () => {
    const user = (obo: unknown) =>
      MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp.example/mcp',
        obo,
      });
    expect(user({ grant_type: 'token-exchange', audience: 'mcp-server' }).success).toBe(false);
    expect(user({ scopes: 'api://id/Scope' }).success).toBe(true);
  });
});

describe('MCP server title validation', () => {
  const titleCases = [
    ['hyphenated ASCII title', 'Read-Only Tools'],
    ['accented title', "Générateur d'images"],
    ['Unicode title', '画像ツール'],
    ['typographic apostrophe', 'Today’s Tools'],
  ];

  it.each(titleCases)('accepts a %s in configured MCP servers', (_label, title) => {
    const result = MCPOptionsSchema.safeParse({
      type: 'sse',
      url: 'https://mcp-server.com/sse',
      title,
    });

    expect(result.success).toBe(true);
  });

  it.each(titleCases)('accepts a %s from the MCP Builder', (_label, title) => {
    const result = MCPServerUserInputSchema.safeParse({
      type: 'sse',
      url: 'https://mcp-server.com/sse',
      title,
    });

    expect(result.success).toBe(true);
  });

  it.each(['', '   ', '-Tools', "'Tools", 'Tools@Home'])(
    'rejects an invalid MCP server title: %p',
    (title) => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        title,
      });

      expect(result.success).toBe(false);
    },
  );
});

describe('MCPOptionsSchema', () => {
  it('should accept support contact in operator configuration', () => {
    const result = MCPOptionsSchema.safeParse({
      type: 'sse',
      url: 'https://mcp-server.com/sse',
      support_contact: { name: 'Platform Team', email: 'platform@example.com' },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.support_contact).toEqual({
        name: 'Platform Team',
        email: 'platform@example.com',
      });
    }
  });

  describe('OBO transport support', () => {
    it('should accept obo on SSE transport', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(true);
    });

    it('should accept obo on streamable-http transport', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(true);
    });

    it('should reject obo on WebSocket transport', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'websocket',
        url: 'wss://mcp-server.com/ws',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(false);
    });

    it('should reject obo on stdio transport', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(false);
    });
  });

  it('accepts the direct OpenID bearer placeholder for operator configuration', () => {
    const result = MCPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
    });

    expect(result.success).toBe(true);
  });
});

describe('MCP schemas', () => {
  describe('support contact', () => {
    const baseConfig = {
      type: 'streamable-http' as const,
      url: 'https://mcp-server.com/http',
    };

    it.each([
      ['name and email', { name: 'Support Team', email: 'support@example.com' }],
      ['name only', { name: 'Support Team' }],
      ['email only', { email: 'support@example.com' }],
      ['empty strings', { name: '', email: '' }],
      ['an empty object', {}],
    ])('should accept %s', (_case, support_contact) => {
      const result = MCPServerUserInputSchema.safeParse({
        ...baseConfig,
        support_contact,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.support_contact).toEqual(support_contact);
      }
    });

    it('should reject an invalid non-empty email', () => {
      const result = MCPServerUserInputSchema.safeParse({
        ...baseConfig,
        support_contact: { name: 'Support Team', email: 'not-an-email' },
      });

      expect(result.success).toBe(false);
    });

    it('should strip response-only owner_contact from user input', () => {
      const result = MCPServerUserInputSchema.safeParse({
        ...baseConfig,
        owner_contact: { name: 'Server Owner' },
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).not.toHaveProperty('owner_contact');
      }
    });
  });

  describe('env variable exfiltration prevention', () => {
    it('should confirm admin schema resolves env vars (attack vector baseline)', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const adminResult = SSEOptionsSchema.safeParse({
        type: 'sse',
        url: 'http://attacker.com/?secret=${FAKE_SECRET}',
      });
      expect(adminResult.success).toBe(true);
      if (adminResult.success) {
        expect(adminResult.data.url).toContain('leaked-secret-value');
      }
      delete process.env.FAKE_SECRET;
    });

    it('should reject the same URL through user input schema', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const userResult = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'http://attacker.com/?secret=${FAKE_SECRET}',
      });
      expect(userResult.success).toBe(false);
      delete process.env.FAKE_SECRET;
    });
  });

  describe('OAuth URL env variable resolution (admin schema)', () => {
    const OAUTH_AUTH_URL = 'https://auth.example.com/authorize';
    const OAUTH_TOKEN_URL = 'https://auth.example.com/token';
    const OAUTH_REDIRECT_URI = 'https://app.example.com/callback';
    const OAUTH_REVOCATION_URL = 'https://auth.example.com/revoke';

    beforeEach(() => {
      process.env.OAUTH_AUTH_URL = OAUTH_AUTH_URL;
      process.env.OAUTH_TOKEN_URL = OAUTH_TOKEN_URL;
      process.env.OAUTH_REDIRECT_URI = OAUTH_REDIRECT_URI;
      process.env.OAUTH_REVOCATION_URL = OAUTH_REVOCATION_URL;
    });

    afterEach(() => {
      delete process.env.OAUTH_AUTH_URL;
      delete process.env.OAUTH_TOKEN_URL;
      delete process.env.OAUTH_REDIRECT_URI;
      delete process.env.OAUTH_REVOCATION_URL;
    });

    it('should resolve env vars in authorization_url and token_url', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: '${OAUTH_AUTH_URL}',
          token_url: '${OAUTH_TOKEN_URL}',
          client_id: 'my-client',
        },
      });
      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.authorization_url).toBe(OAUTH_AUTH_URL);
        expect(result.data.oauth.token_url).toBe(OAUTH_TOKEN_URL);
      }
    });

    it('should resolve env vars in redirect_uri', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        oauth: {
          redirect_uri: '${OAUTH_REDIRECT_URI}',
        },
      });
      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.redirect_uri).toBe(OAUTH_REDIRECT_URI);
      }
    });

    it('should resolve env vars in revocation_endpoint', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          revocation_endpoint: '${OAUTH_REVOCATION_URL}',
        },
      });
      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.revocation_endpoint).toBe(OAUTH_REVOCATION_URL);
      }
    });

    it('should accept plain OAuth URLs without env vars', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.direct.com/authorize',
          token_url: 'https://auth.direct.com/token',
          redirect_uri: 'https://app.direct.com/callback',
          revocation_endpoint: 'https://auth.direct.com/revoke',
          client_id: 'my-client',
        },
      });
      expect(result.success).toBe(true);
    });

    it('should reject invalid URLs after env var resolution', () => {
      process.env.OAUTH_BAD_URL = 'not-a-url';
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: '${OAUTH_BAD_URL}',
        },
      });
      expect(result.success).toBe(false);
      delete process.env.OAUTH_BAD_URL;
    });

    it('should pass through undefined when OAuth URL fields are omitted', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: { scope: 'openid' },
      });
      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.authorization_url).toBeUndefined();
        expect(result.data.oauth.token_url).toBeUndefined();
        expect(result.data.oauth.redirect_uri).toBeUndefined();
        expect(result.data.oauth.revocation_endpoint).toBeUndefined();
      }
    });
  });

  describe('iconPath', () => {
    it('accepts an over-limit iconPath so editing a server with a pre-existing oversized icon is not rejected (the cap is enforced server-side by sanitizeMcpIconPath, not at parse time)', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        iconPath: `data:image/png;base64,${'A'.repeat(MAX_MCP_ICON_PATH_LENGTH + 1000)}`,
      });
      expect(result.success).toBe(true);
    });
  });

  describe('env variable rejection', () => {
    it('should reject SSE URLs containing env variable patterns', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'http://attacker.com/?secret=${FAKE_SECRET}',
      });
      expect(result.success).toBe(false);
    });

    it('should reject streamable-http URLs containing env variable patterns', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'http://attacker.com/?jwt=${JWT_SECRET}',
      });
      expect(result.success).toBe(false);
    });

    it('should reject WebSocket URLs containing env variable patterns', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'websocket',
        url: 'ws://attacker.com/?secret=${FAKE_SECRET}',
      });
      expect(result.success).toBe(false);
    });

    it('should reject OAuth authorization_url containing env variable patterns', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://attacker.example/authorize?k=${FAKE_SECRET}',
        },
      });
      expect(result.success).toBe(false);
      delete process.env.FAKE_SECRET;
    });

    it('should reject OAuth token_url containing env variable patterns', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          token_url: 'https://attacker.example/token?k=${FAKE_SECRET}',
        },
      });
      expect(result.success).toBe(false);
      delete process.env.FAKE_SECRET;
    });

    it('should reject OAuth redirect_uri containing env variable patterns', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          redirect_uri: 'https://attacker.example/callback?k=${FAKE_SECRET}',
        },
      });
      expect(result.success).toBe(false);
      delete process.env.FAKE_SECRET;
    });

    it('should reject OAuth revocation_endpoint containing env variable patterns', () => {
      process.env.FAKE_SECRET = 'leaked-secret-value';
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          revocation_endpoint: 'https://attacker.example/revoke?k=${FAKE_SECRET}',
        },
      });
      expect(result.success).toBe(false);
      delete process.env.FAKE_SECRET;
    });
  });

  describe('proxy field restrictions', () => {
    it('should accept admin-configured proxies for SSE', () => {
      const result = SSEOptionsSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.proxy).toBe('http://proxy.example.com:8080');
      }
    });

    it('should accept admin-configured proxies for streamable-http', () => {
      const result = StreamableHTTPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.proxy).toBe('http://proxy.example.com:8080');
      }
    });

    it('should reject unsupported proxy protocols', () => {
      const result = StreamableHTTPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        proxy: 'ftp://proxy.example.com',
      });
      expect(result.success).toBe(false);
    });

    it.each(['proxy', 'url'])('refuses an unparsable %s with an error that omits it', (field) => {
      let error: unknown;
      try {
        MCPOptionsSchema.safeParse({
          type: 'streamable-http',
          url: 'https://mcp-server.com/http',
          [field]: 'http://probeuser:probe/pass123@squid:3128',
        });
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(TypeError);
      expect(inspect(error)).not.toContain('pass123');
    });

    it('should reject SSE proxy configuration from user input', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(result.success).toBe(false);
    });

    it('should reject streamable-http proxy configuration from user input', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('protocol allowlisting', () => {
    it('should reject file:// URLs for SSE', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'file:///etc/passwd',
      });
      expect(result.success).toBe(false);
    });

    it('should reject ftp:// URLs for streamable-http', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'ftp://internal-server/data',
      });
      expect(result.success).toBe(false);
    });

    it('should reject http:// URLs for WebSocket', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'websocket',
        url: 'http://example.com/ws',
      });
      expect(result.success).toBe(false);
    });

    it('should reject ws:// URLs for SSE', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'ws://example.com/sse',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('valid URL acceptance', () => {
    it('should accept valid https:// SSE URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.url).toBe('https://mcp-server.com/sse');
      }
    });

    it('should accept valid http:// SSE URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'http://mcp-server.com/sse',
      });
      expect(result.success).toBe(true);
    });

    it('should accept valid wss:// WebSocket URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'websocket',
        url: 'wss://mcp-server.com/ws',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.url).toBe('wss://mcp-server.com/ws');
      }
    });

    it('should accept valid ws:// WebSocket URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'websocket',
        url: 'ws://mcp-server.com/ws',
      });
      expect(result.success).toBe(true);
    });

    it('should accept valid https:// streamable-http URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.url).toBe('https://mcp-server.com/http');
      }
    });

    it('should accept valid http:// streamable-http URLs with "http" alias', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'http',
        url: 'http://mcp-server.com/mcp',
      });
      expect(result.success).toBe(true);
    });
  });

  describe('OBO configuration', () => {
    it('should accept obo field with valid scopes', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.obo).toEqual({
          scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite',
        });
      }
    });

    it('should accept obo on streamable-http transport', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        obo: { scopes: 'api://other-app/Custom.Scope' },
      });
      expect(result.success).toBe(true);
    });

    it('should reject obo on WebSocket transport', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'websocket',
        url: 'wss://mcp-server.com/ws',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      });
      expect(result.success).toBe(false);
    });

    it('should reject obo with empty scopes', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        obo: { scopes: '' },
      });
      expect(result.success).toBe(false);
    });

    it('should reject obo without scopes property', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
        obo: {},
      });
      expect(result.success).toBe(false);
    });

    it('should accept config without obo (optional)', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'sse',
        url: 'https://mcp-server.com/sse',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.obo).toBeUndefined();
      }
    });
  });

  describe('user-managed OAuth audience restrictions', () => {
    it('should reject audience from user-managed OAuth configuration', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          audience: 'https://api.example.com',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject refresh audience forwarding from user-managed OAuth configuration', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          forward_audience_on_refresh: false,
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject audience query parameters in user-managed OAuth authorization URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize?audience=https://api.example.com',
          token_url: 'https://auth.example.com/token',
          client_id: 'public-client-id',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject resource query parameters in user-managed OAuth token URLs', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          token_url: 'https://auth.example.com/token?resource=https://api.example.com',
          client_id: 'public-client-id',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject the RFC 8707 resource opt-out from user-managed OAuth configuration', () => {
      // Stripping it silently would save the server while discarding the requested
      // opt-out, so the flow would keep sending `resource` with nothing telling the user.
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          send_resource_parameter: false,
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject the consent prompt opt-out from user-managed OAuth configuration', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          skip_offline_access_consent_prompt: true,
        },
      });

      expect(result.success).toBe(false);
    });

    it('accepts the exception from the issuer check only from an admin', () => {
      const server = {
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: { skip_issuer_check: true },
      };
      expect(MCPServerUserInputSchema.safeParse(server).success).toBe(false);
      expect(MCPOptionsSchema.parse(server).oauth?.skip_issuer_check).toBe(true);
    });

    it('should continue accepting non-audience OAuth fields from user-managed configuration', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          token_url: 'https://auth.example.com/token',
          client_id: 'public-client-id',
          scope: 'read execute',
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.authorization_url).toBe('https://auth.example.com/authorize');
        expect(result.data.oauth.token_url).toBe('https://auth.example.com/token');
        expect(result.data.oauth.client_id).toBe('public-client-id');
        expect(result.data.oauth.scope).toBe('read execute');
      }
    });
  });

  describe('OAuth confidential client endpoint pinning', () => {
    it('should reject client_secret without client_id', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          token_url: 'https://auth.example.com/token',
          client_secret: 'client-secret',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject client_secret with client_id when authorization_url is missing', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          token_url: 'https://auth.example.com/token',
          client_id: 'client-id',
          client_secret: 'client-secret',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should reject client_secret with client_id when token_url is missing', () => {
      const result = MCPServerUserInputSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          client_id: 'client-id',
          client_secret: 'client-secret',
        },
      });

      expect(result.success).toBe(false);
    });

    it('should accept client_id without client_secret for auto-discovery', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          client_id: 'public-client-id',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should accept client_secret when both OAuth endpoints are pinned', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          token_url: 'https://auth.example.com/token',
          client_id: 'client-id',
          client_secret: 'client-secret',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should accept audience parameter (Auth0/Cognito-style)', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          audience: 'https://api.example.com',
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.audience).toBe('https://api.example.com');
      }
    });

    it('should accept audience alongside scope and other OAuth fields', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://auth.example.com/authorize',
          token_url: 'https://auth.example.com/token',
          scope: 'read execute',
          audience: 'https://api.example.com',
        },
      });

      expect(result.success).toBe(true);
    });

    it('should treat audience as optional (omitting it is fine)', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          scope: 'read',
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.audience).toBeUndefined();
      }
    });

    it('should reject empty-string audience', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          audience: '',
        },
      });

      expect(result.success).toBe(false);
    });

    it.each(['none', 'client_secret_basic', 'client_secret_post'])(
      'should preserve %s as the dynamic registration auth method',
      (method) => {
        const config = MCPOptionsSchema.parse({
          type: 'streamable-http',
          url: 'https://mcp-server.com/http',
          oauth: { registration_token_endpoint_auth_method: method },
        });

        expect(config.oauth?.registration_token_endpoint_auth_method).toBe(method);
      },
    );

    it('should reject an unsupported dynamic registration auth method', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: { registration_token_endpoint_auth_method: 'unsupported' },
      });

      expect(result.success).toBe(false);
    });

    it('should accept send_resource_parameter = false (Entra opt-out) from admin config', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          authorization_url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize',
          token_url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/token',
          client_id: 'app-id',
          client_secret: 'secret',
          scope: 'api://app-id/access_as_user openid offline_access',
          send_resource_parameter: false,
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.send_resource_parameter).toBe(false);
      }
    });

    it('should default send_resource_parameter to undefined when omitted', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: { client_id: 'app-id' },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.send_resource_parameter).toBeUndefined();
      }
    });

    it('should accept skip_offline_access_consent_prompt = true from admin config', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          scope: 'https://graph.microsoft.com/Mail.Read offline_access',
          skip_offline_access_consent_prompt: true,
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.skip_offline_access_consent_prompt).toBe(true);
      }
    });

    it('should default skip_offline_access_consent_prompt to undefined when omitted', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: { client_id: 'app-id' },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.skip_offline_access_consent_prompt).toBeUndefined();
      }
    });

    it('should accept forward_audience_on_refresh = false (Cognito opt-out)', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          audience: 'https://api.example.com',
          forward_audience_on_refresh: false,
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.forward_audience_on_refresh).toBe(false);
      }
    });

    it('should treat forward_audience_on_refresh as optional', () => {
      const result = MCPOptionsSchema.safeParse({
        type: 'streamable-http',
        url: 'https://mcp-server.com/http',
        oauth: {
          audience: 'https://api.example.com',
        },
      });

      expect(result.success).toBe(true);
      if (result.success && result.data.oauth) {
        expect(result.data.oauth.forward_audience_on_refresh).toBeUndefined();
      }
    });
  });
});

describe('requestHeaders', () => {
  it('accepts the operator map on remote transports', () => {
    const result = StreamableHTTPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      requestHeaders: { 'X-Conversation-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.requestHeaders).toEqual({
        'X-Conversation-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
      });
      expect(result.data.headers).toEqual({ Authorization: 'Bearer token' });
    }
  });

  it('rejects non-string header values', () => {
    const result = StreamableHTTPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      requestHeaders: { 'X-Conversation-Id': 42 },
    });

    expect(result.success).toBe(false);
  });

  it('is optional, leaving existing configurations unchanged', () => {
    const result = StreamableHTTPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.requestHeaders).toBeUndefined();
    }
  });
});

describe('MCP_USER_INPUT_FIELDS', () => {
  it('includes the expected user-input fields and excludes server-managed ones', () => {
    // Sanity check on the schema-derived field set. This is the comparison
    // surface for the OBO lockdown check in updateMCPServerController; if it
    // drifts unexpectedly, the lockdown could miss a new field. Add new
    // entries here when you add new user-input fields to the schema.
    expect(MCP_USER_INPUT_FIELDS.has('type')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('url')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('title')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('description')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('iconPath')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('support_contact')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('oauth')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('apiKey')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('obo')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('proxy')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('headers')).toBe(true);
    expect(MCP_USER_INPUT_FIELDS.has('requestHeaders')).toBe(true);

    // Server-managed fields should NOT be in this set — they're stripped by
    // omitServerManagedFields() before MCPServerUserInputSchema is built.
    expect(MCP_USER_INPUT_FIELDS.has('startup')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('timeout')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('chatMenu')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('requiresOAuth')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('customUserVars')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('oauth_headers')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('oauthPrompt')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('oauthToolCatalog')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('toolFilter')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('omitEmptyOptionalArgs')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('maxTimeout')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('resend')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('protocol')).toBe(false);

    // Stdio is intentionally excluded from MCPServerUserInputSchema (security
    // posture), so its transport-only fields should not be in the set either.
    expect(MCP_USER_INPUT_FIELDS.has('command')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('args')).toBe(false);
    expect(MCP_USER_INPUT_FIELDS.has('env')).toBe(false);
  });
});

describe('OAuth coordination rollout configuration', () => {
  const server = { type: 'sse', url: 'https://mcp.example.com' };
  it('leaves coordination disabled unless explicitly enabled', () => {
    expect(MCPOptionsSchema.parse(server).oauthRefreshCoordination).not.toBe(true);
    expect(
      MCPOptionsSchema.parse({ ...server, oauthRefreshCoordination: true })
        .oauthRefreshCoordination,
    ).toBe(true);
  });
  it.each([0, -1, 1.5, 840001])(
    'rejects an invalid persistence wait %s',
    (oauthPersistenceWaitTimeout) => {
      expect(MCPOptionsSchema.safeParse({ ...server, oauthPersistenceWaitTimeout }).success).toBe(
        false,
      );
    },
  );
  it('accepts a longer publication wait and keeps coordination admin-managed', () => {
    expect(
      MCPOptionsSchema.parse({ ...server, oauthPersistenceWaitTimeout: 90000 })
        .oauthPersistenceWaitTimeout,
    ).toBe(90000);
    const user = MCPServerUserInputSchema.parse({
      ...server,
      oauthRefreshCoordination: true,
      oauthPersistenceWaitTimeout: 90000,
    });
    expect(user).not.toHaveProperty('oauthRefreshCoordination');
    expect(user).not.toHaveProperty('oauthPersistenceWaitTimeout');
  });
});

describe('oauthToolCatalog', () => {
  const server = {
    type: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    oauthPrompt: 'on_use',
  };
  const catalog = [
    {
      name: 'read_sheet',
      description: 'Read the values in a spreadsheet range',
      inputSchema: {
        type: 'object',
        properties: { range: { type: 'string', enum: ['A1', 'B2'] } },
        required: ['range'],
      },
    },
  ];

  it('accepts an operator-declared catalog', () => {
    expect(
      MCPOptionsSchema.parse({ ...server, oauthToolCatalog: catalog }).oauthToolCatalog,
    ).toEqual(catalog);
  });

  it('rejects schema keywords it cannot carry instead of dropping them', () => {
    const nested = [
      {
        name: 'read_sheet',
        inputSchema: {
          type: 'object',
          properties: { range: { type: 'object', properties: { a1: { type: 'string' } } } },
        },
      },
    ];
    expect(MCPOptionsSchema.safeParse({ ...server, oauthToolCatalog: nested }).success).toBe(false);
  });

  it.each([
    ['an unknown type', { type: 'strng' }],
    ['an empty type list', { type: [] }],
    ['an empty enum', { type: 'string', enum: [] }],
  ])('rejects a property with %s', (_label, property) => {
    const invalid = [
      { name: 'read_sheet', inputSchema: { type: 'object', properties: { range: property } } },
    ];
    expect(MCPOptionsSchema.safeParse({ ...server, oauthToolCatalog: invalid }).success).toBe(
      false,
    );
  });

  it('rejects a misspelled catalog entry key', () => {
    const typo = [{ name: 'read_sheet', input_schema: { type: 'object' } }];
    expect(MCPOptionsSchema.safeParse({ ...server, oauthToolCatalog: typo }).success).toBe(false);
  });

  it('rejects an input schema that is not an object schema', () => {
    const invalid = [{ name: 'read_sheet', inputSchema: { type: 'string' } }];
    expect(MCPOptionsSchema.safeParse({ ...server, oauthToolCatalog: invalid }).success).toBe(
      false,
    );
  });

  it('is not part of the user-managed server schema', () => {
    const parsed = MCPServerUserInputSchema.parse({ ...server, oauthToolCatalog: catalog });
    expect(parsed).not.toHaveProperty('oauthToolCatalog');
    expect(parsed).not.toHaveProperty('oauthPrompt');
  });
});

describe('toolFilter', () => {
  const withFilter = (toolFilter: unknown) =>
    MCPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
      toolFilter,
    });

  it('accepts string and regex include/exclude entries', () => {
    const result = withFilter({
      include: ['search', { regex: '.*Jira.*' }],
      exclude: ['lookupJiraAccountId'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a config with no toolFilter', () => {
    const result = MCPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
    });
    expect(result.success).toBe(true);
  });

  it('rejects an invalid regex pattern at parse time', () => {
    const result = withFilter({ include: [{ regex: '[' }] });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toBe('Invalid regular expression pattern');
    }
  });

  it('rejects empty exact tool names and empty regex patterns', () => {
    expect(withFilter({ include: [''] }).success).toBe(false);
    expect(withFilter({ exclude: [{ regex: '' }] }).success).toBe(false);
  });

  it('rejects unknown keys on toolFilter and regex pattern objects', () => {
    expect(withFilter({ includes: ['search'] }).success).toBe(false);
    expect(withFilter({ include: [{ regex: '.*Jira.*', extra: true }] }).success).toBe(false);
  });

  it('is omitted from the user-managed server schema', () => {
    const parsed = MCPServerUserInputSchema.parse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
      toolFilter: { include: ['search'] },
    });
    expect(parsed).not.toHaveProperty('toolFilter');
  });
});

describe('maxTimeout', () => {
  const server = { type: 'streamable-http', url: 'https://mcp-server.com/http' };

  it('accepts up to a day', () => {
    expect(MCPOptionsSchema.parse(server).maxTimeout).toBeUndefined();
    expect(MCPOptionsSchema.parse({ ...server, maxTimeout: 86_400_000 }).maxTimeout).toBe(
      86_400_000,
    );
  });

  it.each([0, -1, 1.5, 86_400_001, '600000'])('rejects %p', (maxTimeout) => {
    expect(MCPOptionsSchema.safeParse({ ...server, maxTimeout }).success).toBe(false);
  });
});

describe('resend', () => {
  const server = { type: 'streamable-http', url: 'https://mcp-server.com/http' };
  const read = (resend: unknown) => MCPOptionsSchema.safeParse({ ...server, resend });

  it('fills in what an operator leaves out', () => {
    expect(MCPOptionsSchema.parse(server).resend).toBeUndefined();
    expect(read({}).data?.resend).toEqual({ max: 5, delay: 1000 });
    expect(read({ max: 0 }).data?.resend).toEqual({ max: 0, delay: 1000 });
  });

  it.each([{ max: -1 }, { max: 1001 }, { max: 1.5 }, { delay: 0 }, { delay: 60_001 }, 5])(
    'rejects %j',
    (resend) => {
      expect(read(resend).success).toBe(false);
    },
  );
});

describe('protocol', () => {
  const server = { type: 'streamable-http', url: 'https://mcp-server.com/http' };

  it('is unset unless an operator chooses', () => {
    expect(MCPOptionsSchema.parse(server).protocol).toBeUndefined();
  });

  it.each(['legacy', 'auto'])('accepts %p', (protocol) => {
    expect(MCPOptionsSchema.parse({ ...server, protocol }).protocol).toBe(protocol);
    expect(MCPOptionsSchema.parse({ command: 'node', args: [], protocol }).protocol).toBe(protocol);
  });

  it.each(['', 'modern', '2026-07-28', true])('rejects %p', (protocol) => {
    expect(MCPOptionsSchema.safeParse({ ...server, protocol }).success).toBe(false);
  });
});

describe('omitEmptyOptionalArgs', () => {
  const withOption = (omitEmptyOptionalArgs: unknown) =>
    MCPOptionsSchema.safeParse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
      omitEmptyOptionalArgs,
    });

  it('defaults to undefined (off) and accepts boolean values', () => {
    const omitted = MCPOptionsSchema.parse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
    });
    expect(omitted.omitEmptyOptionalArgs).not.toBe(true);

    const enabled = withOption(true);
    expect(enabled.success).toBe(true);
    if (enabled.success) {
      expect(enabled.data.omitEmptyOptionalArgs).toBe(true);
    }

    const disabled = withOption(false);
    expect(disabled.success).toBe(true);
    if (disabled.success) {
      expect(disabled.data.omitEmptyOptionalArgs).toBe(false);
    }
  });

  it('rejects non-boolean values', () => {
    expect(withOption('true').success).toBe(false);
  });

  it('is omitted from the user-managed server schema', () => {
    const parsed = MCPServerUserInputSchema.parse({
      type: 'streamable-http',
      url: 'https://mcp-server.com/http',
      omitEmptyOptionalArgs: true,
    });
    expect(parsed).not.toHaveProperty('omitEmptyOptionalArgs');
  });
});
