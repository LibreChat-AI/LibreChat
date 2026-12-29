import { inspect } from 'util';
import { logger } from '@librechat/data-schemas';
import {
  InvalidGrantError,
  InvalidScopeError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Request, Response } from 'express';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import type { FlowStateManager } from '~/flow/manager';
import { createMCPOAuthCallbackHandler } from './routes';
import { getSafeOAuthError } from './errors';
import { IssuerError } from './issuer';

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  };
});

function createResponse(): { res: Response; redirect: jest.Mock } {
  const redirect = jest.fn();
  return { res: { redirect } as unknown as Response, redirect };
}

function createRequest(
  serverName: string,
  query: Record<string, unknown>,
): Request<{ serverName: string }> {
  return {
    params: { serverName },
    query,
  } as unknown as Request<{ serverName: string }>;
}

const claimedResult = {
  status: 'claimed' as const,
  flowId: 'user-1:databricks',
  metadata: {
    serverName: 'databricks',
    userId: 'user-1',
    serverUrl: 'https://mcp.example.com',
    state: 'state-1',
    codeVerifier: 'verifier-1',
    clientInfo: { client_id: 'client-1' },
    metadata: {},
  } as MCPOAuthFlowMetadata,
  attempt: { createdAt: 1000, state: 'state-1' },
};

describe('createMCPOAuthCallbackHandler', () => {
  const failFlowIfCurrent = jest.fn().mockResolvedValue('updated');
  const flowManager = {
    failFlowIfCurrent,
    getFlowState: jest.fn().mockResolvedValue(null),
  } as unknown as FlowStateManager<MCPOAuthTokens>;
  const oauth = {
    parseFlowId: jest.fn(),
    resolveCallbackLocator: jest.fn(),
    retireCallbackLocator: jest.fn(),
    completeOAuthFlow: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs safe code and server name and forwards allowlisted provider error without raw description', async () => {
    const secret = 'sentinel-provider-description';
    const claimCallback = jest.fn().mockResolvedValue(claimedResult);
    const handler = createMCPOAuthCallbackHandler({
      getFlowManager: () => flowManager,
      oauth,
      claimCallback,
      completeAuthorization: jest.fn(),
    });
    const { res, redirect } = createResponse();

    await handler(
      createRequest('databricks', {
        error: 'invalid_scope',
        error_description: secret,
        state: 'state-1',
      }),
      res,
      jest.fn(),
    );

    expect(logger.error).toHaveBeenCalledWith(
      '[MCP OAuth] OAuth error received for databricks: invalid_scope',
      {
        serverName: 'databricks',
        error: 'invalid_scope',
      },
    );
    expect(failFlowIfCurrent).toHaveBeenCalledWith(
      'user-1:databricks',
      'mcp_oauth',
      1000,
      'state-1',
      'invalid_scope',
    );
    expect(redirect).toHaveBeenCalledWith('/oauth/error?error=invalid_scope');
    expect(inspect(jest.mocked(logger.error).mock.calls, { depth: null })).not.toContain(secret);
    expect(inspect(redirect.mock.calls, { depth: null })).not.toContain(secret);
  });

  it('treats unknown provider callback errors as unknown without logging or forwarding raw text', async () => {
    const rawCode = 'sentinel_custom_provider_code';
    const rawDescription = 'sentinel-provider-description';
    const claimCallback = jest.fn().mockResolvedValue(claimedResult);
    const handler = createMCPOAuthCallbackHandler({
      getFlowManager: () => flowManager,
      oauth,
      claimCallback,
      completeAuthorization: jest.fn(),
    });
    const { res, redirect } = createResponse();

    await handler(
      createRequest('databricks', {
        error: rawCode,
        error_description: rawDescription,
        state: 'state-1',
      }),
      res,
      jest.fn(),
    );

    expect(logger.error).toHaveBeenCalledWith(
      '[MCP OAuth] OAuth error received for databricks: unknown_error',
      {
        serverName: 'databricks',
        error: 'unknown_error',
      },
    );
    expect(failFlowIfCurrent).toHaveBeenCalledWith(
      'user-1:databricks',
      'mcp_oauth',
      1000,
      'state-1',
      'unknown_error',
    );
    expect(redirect).toHaveBeenCalledWith('/oauth/error?error=unknown_error');
    const serialized = inspect(
      [jest.mocked(logger.error).mock.calls, failFlowIfCurrent.mock.calls, redirect.mock.calls],
      { depth: null },
    );
    expect(serialized).not.toContain(rawCode);
    expect(serialized).not.toContain(rawDescription);
  });

  it.each([
    [
      'safe wrapped invalid_scope',
      getSafeOAuthError(
        new InvalidScopeError('sentinel-scope-detail'),
        'OAuth token exchange failed',
      ),
      'invalid_scope',
    ],
    ['direct SDK invalid_grant', new InvalidGrantError('sentinel-grant-detail'), 'invalid_grant'],
    [
      'an issuer that was not confirmed',
      new IssuerError('databricks'),
      'issuer_mismatch',
      '&serverName=databricks',
    ],
  ])(
    'logs and redirects safe code when token exchange fails (%s)',
    async (_label, error, expectedCode, rest = '') => {
      const claimCallback = jest.fn().mockResolvedValue(claimedResult);
      const handler = createMCPOAuthCallbackHandler({
        getFlowManager: () => flowManager,
        oauth,
        claimCallback,
        completeAuthorization: jest.fn().mockRejectedValue(error),
      });
      const { res, redirect } = createResponse();

      await handler(
        createRequest('databricks', { code: 'auth-code', state: 'state-1' }),
        res,
        jest.fn(),
      );

      expect(logger.error).toHaveBeenCalledWith(
        `[MCP OAuth] OAuth callback error for databricks: ${expectedCode}`,
        {
          type: 'Error',
          serverName: 'databricks',
          error: expectedCode,
        },
      );
      expect(redirect).toHaveBeenCalledWith(`/oauth/error?error=${expectedCode}${rest}`);
      const serialized = inspect([jest.mocked(logger.error).mock.calls, redirect.mock.calls], {
        depth: null,
      });
      expect(serialized).not.toContain('sentinel-');
    },
  );

  it.each<[string, unknown, string | undefined]>([
    ['as it came', 'https://auth.example.com', 'https://auth.example.com'],
    ['given twice, as one that matches nothing', ['https://a.example.com', ''], ''],
    ['left out', undefined, undefined],
  ])('hands on the issuer of the callback %s', async (_label, iss, expected) => {
    jest.mocked(oauth.completeOAuthFlow).mockClear();
    const handler = createMCPOAuthCallbackHandler({
      getFlowManager: () => flowManager,
      oauth,
      claimCallback: jest.fn().mockResolvedValue(claimedResult),
      completeAuthorization: jest.fn().mockImplementation(async ({ completeOAuthFlow }) => {
        await completeOAuthFlow({}, jest.fn(), jest.fn());
        return {};
      }),
    });
    await handler(
      createRequest('databricks', { code: 'auth-code', state: 'state-1', iss }),
      createResponse().res,
      jest.fn(),
    );
    expect(jest.mocked(oauth.completeOAuthFlow).mock.calls[0]?.[8]).toBe(expected);
  });

  it('falls back to callback_failed for non-OAuth callback failures even if message mentions a code', async () => {
    const claimCallback = jest.fn().mockResolvedValue(claimedResult);
    const handler = createMCPOAuthCallbackHandler({
      getFlowManager: () => flowManager,
      oauth,
      claimCallback,
      completeAuthorization: jest
        .fn()
        .mockRejectedValue(new Error('MCP server invalid_scope was deleted during authorization')),
    });
    const { res, redirect } = createResponse();

    await handler(
      createRequest('invalid_scope', { code: 'auth-code', state: 'state-1' }),
      res,
      jest.fn(),
    );

    expect(logger.error).toHaveBeenCalledWith(
      '[MCP OAuth] OAuth callback error for invalid_scope: callback_failed',
      {
        type: 'Error',
        serverName: 'invalid_scope',
        error: 'callback_failed',
      },
    );
    expect(redirect).toHaveBeenCalledWith('/oauth/error?error=callback_failed');
  });
});
