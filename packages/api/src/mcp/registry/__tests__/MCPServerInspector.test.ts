import dns from 'node:dns';
import { logger } from '@librechat/data-schemas';
import type { MCPConnection } from '~/mcp/connection';
import type * as t from '~/mcp/types';
import { MCPServerInspector } from '~/mcp/registry/MCPServerInspector';
import { createMockConnection } from './mcpConnectionsMock.helper';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { detectOAuthRequirement } from '~/mcp/oauth';
import { getMCPErrorResponse } from '~/mcp/errors';

// Mock external dependencies
jest.mock('../../oauth/detectOAuth', () => ({
  ...jest.requireActual('../../oauth/detectOAuth'),
  detectOAuthRequirement: jest.fn(),
}));
jest.mock('../../MCPConnectionFactory');

const mockDetectOAuthRequirement = detectOAuthRequirement as jest.MockedFunction<
  typeof detectOAuthRequirement
>;

describe('MCPServerInspector', () => {
  let mockConnection: jest.Mocked<MCPConnection>;

  beforeEach(() => {
    mockConnection = createMockConnection('test_server');
    jest.clearAllMocks();
  });

  describe('inspect()', () => {
    it('gives a user one answer for a private host and an unknown one', async () => {
      const lookup = jest.spyOn(dns.promises, 'lookup') as unknown as jest.Mock;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const inspect = (source: t.MCPServerSource) => {
        const config: t.ParsedServerConfig = {
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          requiresOAuth: true,
          source,
        };
        return MCPServerInspector.inspect('test_server', config).then(
          () => null,
          (error: unknown) => getMCPErrorResponse(error),
        );
      };
      try {
        lookup.mockResolvedValue([{ address: '10.20.30.40', family: 4 }]);
        const answer = await inspect('user');
        expect(answer?.body.error).toBe('MCP_DOMAIN_NOT_ALLOWED');
        expect(answer?.body.message).toContain('mcpSettings.allowedAddresses in librechat.yaml');
        expect(answer?.body.message).not.toContain('10.20.30.40');
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('private address'));

        lookup.mockRejectedValue(new Error('getaddrinfo ENOTFOUND mcp.example.com'));
        expect(await inspect('user')).toEqual(answer);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('could not be looked up'));
        /** A lookup that fails while the server starts must not drop an operator's server. */
        expect(await inspect('yaml')).toBeNull();
      } finally {
        lookup.mockRestore();
        warn.mockRestore();
      }
    });

    it('names an optional flag without effect, also when the address is refused', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const field = { title: 'Value', description: '', optional: true };
      try {
        await MCPServerInspector.inspect(
          'test_server',
          {
            type: 'streamable-http',
            url: 'https://{{REGION}}.example.com/{{TEAM}}/mcp',
            requiresOAuth: false,
            customUserVars: { REGION: field, TEAM: field },
          },
          undefined,
          ['other.example.org'],
        ).catch(() => undefined);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('no effect on REGION:'));
      } finally {
        warn.mockRestore();
      }
    });

    it('does not look up a host that a user variable completes', async () => {
      const lookup = jest.spyOn(dns.promises, 'lookup') as unknown as jest.Mock;
      lookup.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
      const inspect = (host: string) => {
        const config: t.ParsedServerConfig = {
          type: 'streamable-http',
          url: `https://${host}/mcp`,
          requiresOAuth: true,
          source: 'user',
          customUserVars: { ENDPOINT_ID: { title: 'Endpoint', description: 'Your endpoint' } },
        };
        return MCPServerInspector.inspect('test_server', config);
      };
      try {
        await expect(inspect('{{ENDPOINT_ID}}.example.com')).resolves.toMatchObject({
          url: 'https://{{ENDPOINT_ID}}.example.com/mcp',
        });
        await expect(inspect('{{OTHER}}.example.com')).rejects.toThrow('mcpSettings');
      } finally {
        lookup.mockRestore();
      }
    });

    it('leaves allowedDomains to the connection when a user or request value sets the host', async () => {
      const inspect = (host: string) =>
        MCPServerInspector.inspect(
          'test_server',
          {
            type: 'streamable-http',
            url: `https://${host}/mcp`,
            requiresOAuth: false,
            customUserVars: { HOST: { title: 'Host', description: 'Your host' } },
          },
          undefined,
          ['team.vendor.example'],
        );
      await expect(inspect('{{HOST}}')).resolves.toMatchObject({ url: 'https://{{HOST}}/mcp' });
      await expect(inspect('{{LIBRECHAT_USER_USERNAME}}')).resolves.toBeDefined();
      await expect(inspect('other.example')).rejects.toThrow('is not allowed');
    });

    it('should process env and fetch all metadata for non-OAuth stdio server with serverInstructions=true', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: true,
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: true,
        resolvedInstructions: 'instructions for test_server',
        requiresOAuth: false,
        capabilities:
          '{"tools":{"listChanged":true},"resources":{"listChanged":true},"prompts":{"get":"getPrompts for test_server"}}',
        tools: 'listFiles',
        toolFunctions: {
          listFiles_mcp_test_server: expect.objectContaining({
            type: 'function',
            function: expect.objectContaining({
              name: 'listFiles_mcp_test_server',
            }),
          }),
        },
        initDuration: expect.any(Number),
      });
    });

    it('should detect OAuth and skip capabilities fetch for streamable-http server', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: true,
        method: 'protected-resource-metadata',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        requiresOAuth: true,
        oauthMetadata: undefined,
        initDuration: expect.any(Number),
      });
    });

    it('should keep trusted direct OpenID bearer configuration out of MCP OAuth detection', async () => {
      const rawConfig = {
        type: 'streamable-http' as const,
        url: 'https://api.example.com/mcp',
        source: 'yaml' as const,
        headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
      } as t.MCPOptions;

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result.requiresOAuth).toBe(false);
      expect(result.oauthMetadata).toBeNull();
      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
    });

    it('recognizes a chat-only direct bearer before probing OAuth metadata', async () => {
      const rawConfig: t.ParsedServerConfig = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        source: 'yaml',
        requestHeaders: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
      };
      (MCPConnectionFactory.create as jest.Mock).mockResolvedValue(mockConnection);
      const result = await MCPServerInspector.inspect('test_server', rawConfig);
      expect(result.requiresOAuth).toBe(false);
      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();
      expect(MCPConnectionFactory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          serverDefinition: rawConfig,
          serverConfig: expect.not.objectContaining({ requestHeaders: expect.anything() }),
        }),
      );
      expect(result.toolFunctions).toBeDefined();
    });

    it('should skip capabilities fetch when startup=false', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        startup: false,
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        startup: false,
        requiresOAuth: false,
        initDuration: expect.any(Number),
      });
    });

    it('should skip capabilities fetch when customUserVars is defined', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@test/mcp-stdio-server'],
        env: { API_KEY: '{{MY_KEY}}' },
        customUserVars: {
          MY_KEY: { title: 'API Key', description: 'Your API key' },
        },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@test/mcp-stdio-server'],
        env: { API_KEY: '{{MY_KEY}}' },
        customUserVars: {
          MY_KEY: { title: 'API Key', description: 'Your API key' },
        },
        requiresOAuth: false,
        initDuration: expect.any(Number),
      });

      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(mockConnection.disconnect).not.toHaveBeenCalled();
    });

    it('should NOT create a temp connection when customUserVars is defined and no connection is provided', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@test/mcp-stdio-server'],
        env: { API_KEY: '{{MY_KEY}}' },
        customUserVars: {
          MY_KEY: { title: 'API Key', description: 'Your API key' },
        },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
      expect(result.capabilities).toBeUndefined();
      expect(result.toolFunctions).toBeUndefined();
    });

    it('should skip capabilities fetch when trusted config needs runtime user context', async () => {
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        headers: {
          'X-LibreChat-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
        },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(result).toEqual({
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        headers: {
          'X-LibreChat-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
        },
        requiresOAuth: false,
        oauthMetadata: undefined,
        initDuration: expect.any(Number),
      });
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
    });

    it('should still probe at startup when body placeholders live only in requestHeaders', async () => {
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        headers: { 'X-Workspace': 'workspace-1' },
        requestHeaders: { 'X-Conversation-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
      };

      const tempMockConnection = createMockConnection('test_server');
      (MCPConnectionFactory.create as jest.Mock).mockResolvedValue(tempMockConnection);

      await MCPServerInspector.inspect('test_server', rawConfig);

      /** The chat-only map must neither block the probe nor reach it. */
      expect(MCPConnectionFactory.create).toHaveBeenCalledTimes(1);
      const probeConfig = (MCPConnectionFactory.create as jest.Mock).mock.calls[0][0].serverConfig;
      expect(probeConfig.headers).toEqual({ 'X-Workspace': 'workspace-1' });
      expect(probeConfig).not.toHaveProperty('requestHeaders');
    });

    it('should skip OAuth detection when trusted URL needs runtime user context', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/users/{{LIBRECHAT_USER_USERNAME}}/mcp',
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(result).toEqual({
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/users/{{LIBRECHAT_USER_USERNAME}}/mcp',
        initDuration: expect.any(Number),
      });
      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
    });

    it('should skip capabilities fetch when obo is configured', async () => {
      // OBO servers mint per-user delegated tokens at tool-call time; an
      // unauthenticated probe at inspection has no valid bearer to attach,
      // so the upstream rejects the MCP `initialize` handshake and the
      // create/update fails with MCP_INSPECTION_FAILED. Treat `obo` as
      // user-scoped auth alongside requiresOAuth and customUserVars.
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result.obo).toEqual({ scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' });
      expect(result.requiresOAuth).toBe(false);
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(mockConnection.disconnect).not.toHaveBeenCalled();
    });

    it('should NOT create a temp connection when obo is configured and no connection is provided', async () => {
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
      expect(result.capabilities).toBeUndefined();
      expect(result.toolFunctions).toBeUndefined();
    });

    it('should not classify an obo server as interactive OAuth from its Bearer challenge', async () => {
      // The credential-less probe of an obo server gets the same 401 Bearer challenge an OAuth
      // server sends, but OBO exchanges the signed-in user's token at connect time instead.
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: true,
        method: 'protected-resource-metadata',
      });

      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(result.requiresOAuth).toBe(false);
    });

    it('should keep custom serverInstructions string and not fetch from server', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: 'Custom instructions here',
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: 'Custom instructions here',
        requiresOAuth: false,
        capabilities:
          '{"tools":{"listChanged":true},"resources":{"listChanged":true},"prompts":{"get":"getPrompts for test_server"}}',
        tools: 'listFiles',
        toolFunctions: expect.any(Object),
        initDuration: expect.any(Number),
      });
    });

    /** The declaration is preserved verbatim: overwriting it in place made a re-inspected
     * config compare unequal to its own YAML cache entry (issue #14798). */
    it('should handle serverInstructions as string "true" and fetch from server', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: 'true', // String "true" from YAML
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: 'true',
        resolvedInstructions: 'instructions for test_server',
        requiresOAuth: false,
        capabilities:
          '{"tools":{"listChanged":true},"resources":{"listChanged":true},"prompts":{"get":"getPrompts for test_server"}}',
        tools: 'listFiles',
        toolFunctions: expect.any(Object),
        initDuration: expect.any(Number),
      });
    });

    it('should handle predefined requiresOAuth without detection', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'sse',
        url: 'https://api.example.com/sse',
        requiresOAuth: true,
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'sse',
        url: 'https://api.example.com/sse',
        requiresOAuth: true,
        initDuration: expect.any(Number),
      });
    });

    it('should set requiresOAuth to false when apiKey.source is admin', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'sse',
        url: 'https://api.example.com/sse',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'my-api-key',
        },
      };

      // OAuth detection should be skipped
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: true, // This would be returned if called, but it shouldn't be
        method: 'protected-resource-metadata',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      // Should NOT call OAuth detection
      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();

      // requiresOAuth should be false due to admin-provided API key
      expect(result.requiresOAuth).toBe(false);
      expect(result.apiKey?.source).toBe('admin');
    });

    it('should set requiresOAuth to false and skip probing when apiKey.source is user', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'sse',
        url: 'https://api.example.com/sse',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
      };

      // A credential-less probe of a bearer server returns the same 401 challenge as
      // an OAuth server. Detection must be skipped so the user's API key is honored
      // instead of forcing an OAuth flow.
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: true, // This would be returned if called, but it shouldn't be
        method: 'protected-resource-metadata',
      });

      // No connection provided: the user's key is supplied per-user at connect time, so
      // inspection must NOT open an unauthenticated connection (it would 401 and fail save).
      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
      expect(result.apiKey?.source).toBe('user');
    });

    it('should honor an explicit oauth block even when a user apiKey is present', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'sse',
        url: 'https://api.example.com/sse',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
        oauth: {
          authorization_url: 'https://api.example.com/oauth/authorize',
          token_url: 'https://api.example.com/oauth/token',
          scope: 'read',
        },
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: true,
        method: 'protected-resource-metadata',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      // An explicit oauth config must take precedence over the apiKey short-circuit.
      expect(mockDetectOAuthRequirement).toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(true);
    });

    it.each([
      [
        'full credentials',
        {
          authorization_url: 'https://auth.example.com/oauth/authorize',
          token_url: 'https://auth.example.com/oauth/token',
          client_id: 'client-123',
          client_secret: 'secret-456',
          scope: 'read write',
        },
      ],
      ['client_id only', { client_id: 'client-123' }],
      ['empty oauth block', {}],
    ])(
      'classifies a bare 401 server with %s as requiring OAuth without opening an unsigned connection',
      async (_label, oauth) => {
        const rawConfig: t.MCPOptions = {
          type: 'streamable-http',
          url: 'https://api.example.com/mcp',
          oauth,
        };
        mockDetectOAuthRequirement.mockResolvedValue({
          requiresOAuth: false,
          method: 'no-metadata-found',
          metadata: null,
          unauthorized: true,
        });

        const result = await MCPServerInspector.inspect('test_server', rawConfig);

        expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
        expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
        expect(result.requiresOAuth).toBe(true);
      },
    );

    it('keeps an open server with a leftover oauth block non-OAuth and lists its tools', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://open.example.com/mcp',
        oauth: {
          client_id: 'stale-client',
        },
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
      expect(result.requiresOAuth).toBe(false);
      expect(mockConnection.fetchTools).toHaveBeenCalled();
      expect(result.tools).toBe('listFiles');
    });

    it('keeps apiKey plus oauth on a bare 401 as non-OAuth like dev', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
        oauth: {
          client_id: 'client-123',
        },
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
        unauthorized: true,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
    });

    it('keeps obo plus oauth on a bare 401 as non-OAuth like dev', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
        oauth: {
          client_id: 'client-123',
        },
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
        unauthorized: true,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
    });

    it.each([
      ['headers', { headers: { Authorization: 'Bearer static-token' } }],
      ['requestHeaders', { requestHeaders: { 'X-API-Key': 'static-key' } }],
      [
        'customUserVars',
        {
          customUserVars: {
            API_KEY: { title: 'API Key', description: 'Your API key' },
          },
        },
      ],
    ])('keeps %s plus oauth on a bare 401 as non-OAuth like dev', async (_label, extra) => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        oauth: {
          client_id: 'client-123',
        },
        ...extra,
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
        unauthorized: true,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
      expect(result.requiresOAuth).toBe(false);
    });

    it('still classifies empty headers plus oauth on a bare 401 as OAuth', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        headers: {},
        requestHeaders: {},
        oauth: {
          client_id: 'client-123',
        },
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
        unauthorized: true,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(mockDetectOAuthRequirement).toHaveBeenCalledTimes(1);
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(true);
    });

    it('keeps startup: false plus oauth as non-OAuth without probing like dev', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        startup: false,
        oauth: {
          client_id: 'client-123',
        },
      };

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(mockDetectOAuthRequirement).not.toHaveBeenCalled();
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(false);
    });

    it('allows YAML configs with ${VAR} placeholders in all three OAuth URLs to start', async () => {
      const rawConfig: t.ParsedServerConfig = {
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        source: 'yaml',
        oauth: {
          authorization_url: '${IDP_AUTHORIZE_URL}',
          token_url: 'https://idp.example.com:${IDP_PORT}/token',
          revocation_endpoint: '${IDP_REVOKE_URL}',
          client_id: 'client-123',
          client_secret: 'secret-456',
        },
      };
      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
        metadata: null,
        unauthorized: true,
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();
      expect(result.requiresOAuth).toBe(true);
    });

    it('should fetch capabilities when server has no tools', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      // Mock server with no tools
      mockConnection.fetchTools = jest.fn().mockResolvedValue([]);
      mockConnection.fetchOrderedToolsSnapshot = jest
        .fn()
        .mockResolvedValue({ tools: [], complete: true });

      const result = await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        requiresOAuth: false,
        capabilities:
          '{"tools":{"listChanged":true},"resources":{"listChanged":true},"prompts":{"get":"getPrompts for test_server"}}',
        tools: '',
        toolFunctions: {},
        initDuration: expect.any(Number),
      });
    });

    it('should create temporary connection when no connection is provided', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: true,
      };

      const tempMockConnection = createMockConnection('test_server');
      (MCPConnectionFactory.create as jest.Mock).mockResolvedValue(tempMockConnection);

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      const result = await MCPServerInspector.inspect('test_server', rawConfig);

      // Verify factory was called to create connection
      expect(MCPConnectionFactory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName: 'test_server',
          serverConfig: expect.objectContaining({ type: 'stdio', command: 'node' }),
        }),
      );

      // Verify temporary connection was disconnected
      expect(tempMockConnection.disconnect).toHaveBeenCalled();

      // Verify result is correct
      expect(result).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: true,
        resolvedInstructions: 'instructions for test_server',
        requiresOAuth: false,
        capabilities:
          '{"tools":{"listChanged":true},"resources":{"listChanged":true},"prompts":{"get":"getPrompts for test_server"}}',
        tools: 'listFiles',
        toolFunctions: expect.any(Object),
        initDuration: expect.any(Number),
      });
    });

    it('should not create temporary connection when connection is provided', async () => {
      const rawConfig: t.MCPOptions = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        serverInstructions: true,
      };

      mockDetectOAuthRequirement.mockResolvedValue({
        requiresOAuth: false,
        method: 'no-metadata-found',
      });

      await MCPServerInspector.inspect('test_server', rawConfig, mockConnection);

      // Verify factory was NOT called
      expect(MCPConnectionFactory.create).not.toHaveBeenCalled();

      // Verify provided connection was NOT disconnected
      expect(mockConnection.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('getToolCatalog()', () => {
    it('should convert MCP tools to LibreChat tool functions format', async () => {
      mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
        complete: true,
        tools: [
          {
            name: 'file_read',
            description: 'Read a file',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
          {
            name: 'file_write',
            description: 'Write a file',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                content: { type: 'string' },
              },
            },
          },
        ],
      });

      const { tools: result } = await MCPServerInspector.getToolCatalog(
        'my_server',
        mockConnection,
      );

      expect(result).toEqual({
        file_read_mcp_my_server: {
          type: 'function',
          function: {
            name: 'file_read_mcp_my_server',
            description: 'Read a file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
        },
        file_write_mcp_my_server: {
          type: 'function',
          function: {
            name: 'file_write_mcp_my_server',
            description: 'Write a file',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                content: { type: 'string' },
              },
            },
          },
        },
      });
    });

    it('should handle empty tools list', async () => {
      mockConnection.fetchOrderedToolsSnapshot = jest
        .fn()
        .mockResolvedValue({ tools: [], complete: true });

      const { tools: result } = await MCPServerInspector.getToolCatalog(
        'my_server',
        mockConnection,
      );

      expect(result).toEqual({});
    });

    it('builds keys with the normalized server name (model-facing contract)', async () => {
      mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
        complete: true,
        tools: [
          {
            name: 'file_read',
            description: 'Read a file',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      });

      const { tools: result } = await MCPServerInspector.getToolCatalog(
        'My Server',
        mockConnection,
      );

      const key = 'file_read_mcp_My_Server';
      expect(Object.keys(result)).toEqual([key]);
      expect(result[key]['function'].name).toBe(key);
    });

    it('strips a redundant server-name prefix from keys and records the raw name', async () => {
      mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
        complete: true,
        tools: [
          {
            name: 'acme_trace_top_time_consuming_operations',
            description: 'Trace',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'list_services',
            description: 'List',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      });

      const { tools: result } = await MCPServerInspector.getToolCatalog('acme', mockConnection);

      const strippedKey = 'trace_top_time_consuming_operations_mcp_acme';
      const plainKey = 'list_services_mcp_acme';
      expect(Object.keys(result).sort()).toEqual([plainKey, strippedKey].sort());
      expect(result[strippedKey]['function'].name).toBe(strippedKey);
      expect(result[strippedKey].serverToolName).toBe('acme_trace_top_time_consuming_operations');
      expect(result[plainKey].serverToolName).toBeUndefined();
    });

    it('rejects an incomplete snapshot before it can replace cached tools', async () => {
      mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
        tools: [{ name: 'partial', inputSchema: { type: 'object' } }],
        complete: false,
      });

      await expect(MCPServerInspector.getToolCatalog('my_server', mockConnection)).rejects.toThrow(
        'Incomplete tools/list snapshot for MCP server my_server',
      );
    });

    describe('toolFilter', () => {
      beforeEach(() => {
        mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
          complete: true,
          tools: [
            { name: 'searchJira', description: '', inputSchema: { type: 'object' } },
            { name: 'createJiraIssue', description: '', inputSchema: { type: 'object' } },
            { name: 'lookupJiraAccountId', description: '', inputSchema: { type: 'object' } },
            { name: 'searchConfluence', description: '', inputSchema: { type: 'object' } },
          ],
        });
      });

      it('keeps only tools matching the include allowlist', async () => {
        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          { include: ['searchConfluence'] },
        );

        expect(Object.keys(result)).toEqual(['searchConfluence_mcp_atlassian']);
      });

      it('supports regex include patterns', async () => {
        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          { include: [{ regex: '.*Jira.*' }] },
        );

        expect(Object.keys(result).sort()).toEqual([
          'createJiraIssue_mcp_atlassian',
          'lookupJiraAccountId_mcp_atlassian',
          'searchJira_mcp_atlassian',
        ]);
      });

      it('removes tools matching the exclude blocklist', async () => {
        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          { exclude: ['lookupJiraAccountId'] },
        );

        expect(Object.keys(result)).not.toContain('lookupJiraAccountId_mcp_atlassian');
        expect(Object.keys(result)).toHaveLength(3);
      });

      it('applies include before exclude', async () => {
        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          {
            include: [{ regex: '.*Jira.*' }],
            exclude: ['lookupJiraAccountId'],
          },
        );

        expect(Object.keys(result).sort()).toEqual([
          'createJiraIssue_mcp_atlassian',
          'searchJira_mcp_atlassian',
        ]);
      });

      it('exposes all tools when filter is undefined or empty', async () => {
        const { tools: noFilter } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
        );
        const { tools: emptyFilter } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          { include: [], exclude: [] },
        );

        expect(Object.keys(noFilter)).toHaveLength(4);
        expect(Object.keys(emptyFilter)).toHaveLength(4);
      });

      it('uses connection.toolFilter when no explicit filter parameter is supplied', async () => {
        const filteredConnection = {
          ...mockConnection,
          toolFilter: { include: ['searchConfluence'] },
        } as unknown as MCPConnection;

        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          filteredConnection,
        );

        expect(Object.keys(result)).toEqual(['searchConfluence_mcp_atlassian']);
      });

      it('applies toolFilter before server-name prefix stripping', async () => {
        mockConnection.fetchOrderedToolsSnapshot = jest.fn().mockResolvedValue({
          complete: true,
          tools: [
            { name: 'search', description: 'Unprefixed', inputSchema: { type: 'object' } },
            { name: 'atlassian_search', description: 'Prefixed', inputSchema: { type: 'object' } },
          ],
        });

        const { tools: result } = await MCPServerInspector.getToolCatalog(
          'atlassian',
          mockConnection,
          undefined,
          undefined,
          { exclude: ['search'] },
        );

        expect(Object.keys(result)).toEqual(['search_mcp_atlassian']);
        expect(result.search_mcp_atlassian.serverToolName).toBe('atlassian_search');
      });
    });
  });
});
