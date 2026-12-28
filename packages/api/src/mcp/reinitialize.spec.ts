import { SseError } from '@modelcontextprotocol/client';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  getMCPConnectFailureReason,
  resolveMCPReinitializeConfig,
  resolveMCPReinitializeResult,
} from './reinitialize';
import { MCPDomainNotAllowedError, MCPTransportAuthenticationError } from './errors';
import { httpError } from './__tests__/helpers/httpError';
import { IssuerError } from './oauth/issuer';

describe('resolveMCPReinitializeConfig', () => {
  const stub: ParsedServerConfig = {
    type: 'streamable-http',
    url: 'https://recovering.example.com/mcp',
    source: 'yaml',
    inspectionFailed: true,
  };

  it('passes a config that did not fail inspection through without recovering it', async () => {
    const recoverServerConfig = jest.fn();
    const healthy: ParsedServerConfig = { ...stub, inspectionFailed: undefined };

    await expect(
      resolveMCPReinitializeConfig({ recoverServerConfig }, 'recovering', healthy, 'user-1'),
    ).resolves.toEqual({ serverConfig: healthy });
    await expect(
      resolveMCPReinitializeConfig({ recoverServerConfig }, 'recovering', undefined, 'user-1'),
    ).resolves.toEqual({ serverConfig: undefined });
    expect(recoverServerConfig).not.toHaveBeenCalled();
  });

  it('continues with the recovered config instead of the stub', async () => {
    const recovered: ParsedServerConfig = { ...stub, inspectionFailed: undefined, tools: 'echo' };
    const recoverServerConfig = jest.fn().mockResolvedValue(recovered);

    await expect(
      resolveMCPReinitializeConfig({ recoverServerConfig }, 'recovering', stub, 'user-1'),
    ).resolves.toEqual({ serverConfig: recovered });
    expect(recoverServerConfig).toHaveBeenCalledWith('recovering', stub, 'user-1');
  });

  it('stops with an unreachable result while the server cannot be recovered', async () => {
    const recoverServerConfig = jest.fn().mockResolvedValue(undefined);

    await expect(
      resolveMCPReinitializeConfig({ recoverServerConfig }, 'recovering', stub, 'user-1'),
    ).resolves.toEqual({
      result: {
        availableTools: null,
        success: false,
        message: "MCP server 'recovering' is still unreachable",
        failureReason: 'unreachable',
        oauthRequired: false,
        serverName: 'recovering',
        oauthUrl: null,
        tools: null,
      },
    });
  });
});

describe('getMCPConnectFailureReason', () => {
  const serverConfig: ParsedServerConfig = {
    type: 'streamable-http',
    url: 'https://saved.example.com/mcp',
    headers: { Authorization: 'Bearer {{SAVED_KEY}}' },
    customUserVars: { SAVED_KEY: { title: 'Key', description: '' } },
    requiresOAuth: false,
    source: 'yaml',
  };
  const refused = httpError(401, 'Error POSTing to endpoint: ');
  const reason = (
    error: unknown,
    config: Partial<ParsedServerConfig> = {},
    oauthRequired = false,
  ) =>
    getMCPConnectFailureReason({
      error,
      oauthRequired,
      serverConfig: { ...serverConfig, ...config } as ParsedServerConfig,
    });

  it.each([
    ['a 401', refused],
    ['a 403', httpError(403, 'Error POSTing to endpoint: ')],
    [
      'a 401 whose text reads like a sign-in challenge',
      httpError(401, 'Error POSTing to endpoint: OAuth authentication required'),
    ],
    ['an SSE stream answered 403', new SseError(403, 'Non-200 status code (403)', {} as never)],
    ['an SSE message answered 401', new Error('Error POSTing to endpoint (HTTP 401): no')],
    ['a status LibreChat read itself', new MCPTransportAuthenticationError(401)],
  ])('names the saved credentials after %s', (_label, error) => {
    expect(reason(error)).toBe('credentials_rejected');
  });

  it('names a sign-in that was refused, also if the server asked for one', () => {
    expect(reason(new IssuerError('saved'), {}, true)).toBe('sign_in_refused');
  });

  it('blames optional values only when the user saved one', () => {
    const optional = {
      ...serverConfig,
      customUserVars: { SAVED_KEY: { title: 'Key', description: '', optional: true } },
    } as ParsedServerConfig;
    const optionalReason = (
      customUserVars?: Record<string, string>,
      config: Partial<ParsedServerConfig> = {},
    ) =>
      getMCPConnectFailureReason({
        error: refused,
        oauthRequired: false,
        serverConfig: { ...optional, ...config } as ParsedServerConfig,
        customUserVars,
      });
    const shared: Partial<ParsedServerConfig> = {
      apiKey: { source: 'admin', authorization_type: 'bearer', key: 'shared' },
    };

    expect(optionalReason()).not.toBe('credentials_rejected');
    expect(optionalReason({ SAVED_KEY: 'mine' })).toBe('credentials_rejected');
    expect(optionalReason(undefined, shared)).not.toBe('credentials_rejected');
    expect(optionalReason({ SAVED_KEY: 'mine' }, shared)).toBe('credentials_rejected');
  });

  it.each([
    ['a server that is down', new Error('connect ECONNREFUSED')],
    ['a timeout', new Error('Connection timeout after 30000ms')],
    [
      'another status whose text mentions one',
      httpError(502, 'Error POSTing to endpoint: upstream returned HTTP 403'),
    ],
    [
      'an SSE message answered 500 whose text mentions one',
      new Error('Error POSTing to endpoint (HTTP 500): Error POSTing to endpoint (HTTP 403)'),
    ],
    ['a domain LibreChat itself does not allow', new MCPDomainNotAllowedError('saved.example.com')],
    ['a thrown value that is not an error', undefined],
  ])('keeps the general reason after %s', (_label, error) => {
    expect(reason(error)).toBe('initialization_failed');
  });

  it.each<[string, Partial<ParsedServerConfig>]>([
    ['takes saved values', {}],
    ['signs in with OAuth', { requiresOAuth: true }],
    ['takes neither', { customUserVars: undefined }],
  ])(
    'does not ask for a sign-in after a 500 that quotes a 401 when the server %s',
    (_l, config) => {
      const text = 'upstream said HTTP 401, OAuth authentication required';
      expect(reason(httpError(500, text), config)).toBe('initialization_failed');
      expect(reason(new Error(`Error POSTing to endpoint (HTTP 500): ${text}`), config)).toBe(
        'initialization_failed',
      );
    },
  );

  it('reads another client error by its text only when the server may have a sign-in', () => {
    const error = httpError(400, 'Error POSTing to endpoint: OAuth required');
    expect(reason(error, { requiresOAuth: true })).toBe('oauth_required');
    expect(reason(error, { requiresOAuth: undefined })).toBe('oauth_required');
    expect(reason(error)).toBe('initialization_failed');
  });

  it('keeps the general reason when the server takes no saved values', () => {
    expect(reason(refused, { customUserVars: undefined })).toBe('initialization_failed');
    expect(reason(refused, { customUserVars: {} })).toBe('initialization_failed');
  });

  it.each<[string, Partial<ParsedServerConfig>]>([
    ['signs in with OAuth', { requiresOAuth: true }],
    ['was never probed for OAuth', { requiresOAuth: undefined }],
    ["exchanges the user's own token", { obo: { scopes: 'api://saved/.default' } }],
    [
      'takes a token of the session',
      {
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
          'X-Key': '{{SAVED_KEY}}',
        },
      },
    ],
    [
      "takes the operator's key",
      { apiKey: { source: 'admin', authorization_type: 'bearer', key: 'operator' } },
    ],
  ])('does not blame saved values when the server also %s', (_label, config) => {
    expect(reason(refused, config)).toBe('initialization_failed');
  });

  it('keeps a sign-in that already started, whatever the connection ended with', () => {
    expect(reason(refused, {}, true)).toBe('oauth_required');
    expect(reason(refused, { requiresOAuth: true }, true)).toBe('oauth_required');
  });

  it.each(['OAuth flow initiated - return early', 'authentication required', 'HTTP 401'])(
    'still reads "%s" as a sign-in',
    (message) => {
      expect(reason(new Error(message), { requiresOAuth: true })).toBe('oauth_required');
      expect(reason(new Error(message), { customUserVars: undefined })).toBe('oauth_required');
    },
  );

  it('reads an unresolved server config as no saved values', () => {
    expect(
      getMCPConnectFailureReason({ error: refused, serverConfig: undefined, oauthRequired: false }),
    ).toBe('initialization_failed');
  });
});

describe('resolveMCPReinitializeResult', () => {
  const tools = [{ name: 'ping', inputSchema: { type: 'object' as const } }];
  const resolve = (
    overrides: Partial<Parameters<typeof resolveMCPReinitializeResult>[0]> = {},
  ): ReturnType<typeof resolveMCPReinitializeResult> =>
    resolveMCPReinitializeResult({
      tools: null,
      oauthUrl: null,
      connected: true,
      snapshot: undefined,
      serverName: 'saved',
      serverConfig: undefined,
      oauthRequired: false,
      availableTools: null,
      oauthExpiresAt: undefined,
      connectFailureReason: 'initialization_failed',
      ...overrides,
    });

  it('succeeds for a connection, with or without tools', () => {
    const message = "MCP server 'saved' reinitialized successfully";
    expect(resolve({ snapshot: {} })).toMatchObject({ success: true, message });
    const loaded = resolve({ snapshot: {}, tools, availableTools: {} });
    expect(loaded).toMatchObject({ success: true, message, tools });
    expect(loaded.failureReason).toBeUndefined();
    expect(loaded).not.toHaveProperty('toolListFailed');
  });

  it('fails for a connection whose tool list failed', () => {
    expect(resolve({ snapshot: { failure: httpError(500, 'no') } })).toMatchObject({
      success: false,
      message: "Failed to reinitialize MCP server 'saved'",
      failureReason: 'initialization_failed',
      toolListFailed: true,
    });
  });

  it('keeps the reason connecting failed with', () => {
    const result = resolve({ connected: false, connectFailureReason: 'credentials_rejected' });
    expect(result).toMatchObject({ success: false, failureReason: 'credentials_rejected' });
    expect(result).not.toHaveProperty('toolListFailed');
  });

  it('succeeds for a sign-in only with a URL or discovered tools', () => {
    const signIn = { connected: false, oauthRequired: true };
    expect(resolve(signIn)).toMatchObject({ success: false, failureReason: 'oauth_required' });
    expect(resolve({ ...signIn, oauthUrl: 'https://auth.example.com' })).toMatchObject({
      success: true,
      message: "MCP server 'saved' ready for OAuth authentication",
    });
    expect(resolve({ ...signIn, tools })).toMatchObject({
      success: true,
      message: "MCP server 'saved' tools discovered, OAuth required for execution",
    });
  });
});
