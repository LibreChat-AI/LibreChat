import { ErrorEvent } from 'eventsource';
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  MCPApiKeyReentryRequiredError,
  getMCPErrorResponse,
  isMCPTransportAuthenticationError,
  MCPTransportAuthenticationError,
  isMCPInitializationError,
  isOAuthAuthenticationError,
  readsAsMCPSignIn,
  createScheduledMCPTransportError,
  ScheduledMCPBearerError,
  MCPAuthenticationRejectedError,
} from './errors';
import { OboTokenResolutionError } from './oauth/obo';

describe('MCP initialization propagation', () => {
  it.each([
    new DOMException('Stopped', 'AbortError'),
    new OboTokenResolutionError('session_refresh_failed', 'Retry later', true),
    new OboTokenResolutionError('session_refresh_failed', 'Sign in', false),
  ])('propagates cancellation and typed credential failures: %s', (error) => {
    const controller = new AbortController();
    controller.abort(error);
    expect(isMCPInitializationError(error, controller.signal)).toBe(true);
  });
  it('does not confuse a dependency abort with cancellation of a live run', () => {
    expect(
      isMCPInitializationError(
        new DOMException('timeout', 'AbortError'),
        new AbortController().signal,
      ),
    ).toBe(false);
  });
  it('keeps unrelated optional-tool failures eligible for fallback', () => {
    expect(isMCPInitializationError(new Error('optional tool unavailable'))).toBe(false);
  });
});

describe('direct bearer transport rejection classification', () => {
  it.each([
    new StreamableHTTPError(401, 'unauthorized'),
    new SseError(403, 'forbidden', new ErrorEvent('error')),
    new UnauthorizedError(),
    new MCPTransportAuthenticationError(401),
  ])('recognizes a structured SDK or HTTP rejection: %s', (error) => {
    expect(isMCPTransportAuthenticationError(error)).toBe(true);
  });

  it.each([
    new McpError(ErrorCode.InternalError, 'downstream HTTP 401 invalid_token'),
    new McpError(401, 'invalid_token'),
    new Error('HTTP 401 invalid_token'),
    new StreamableHTTPError(500, 'downstream HTTP 401'),
  ])('does not infer transport rejection from tool codes or messages: %s', (error) => {
    expect(isMCPTransportAuthenticationError(error)).toBe(false);
  });
});

describe('sign-in classification', () => {
  const quoted = 'upstream said HTTP 401: OAuth authentication required, invalid_token';

  it.each([
    new StreamableHTTPError(500, `Error POSTing to endpoint: ${quoted}`),
    new StreamableHTTPError(503, `Error POSTing to endpoint: ${quoted}`),
    new SseError(502, quoted, new ErrorEvent('error')),
    new Error(`Error POSTing to endpoint (HTTP 500): ${quoted}`),
  ])('does not read a server failure that quotes a 401 as a sign-in: %s', (error) => {
    expect(isOAuthAuthenticationError(error)).toBe(false);
    expect(readsAsMCPSignIn(error)).toBe(false);
  });

  it.each([
    new StreamableHTTPError(401, `Error POSTing to endpoint: ${quoted}`),
    new StreamableHTTPError(403, `Error POSTing to endpoint: ${quoted}`),
    new SseError(401, 'Non-200 status code (401)', new ErrorEvent('error')),
    new Error('Error POSTing to endpoint (HTTP 401): no'),
    new Error(quoted),
    new StreamableHTTPError(-1, quoted),
  ])('still reads a refusal, or an error without a status, as a sign-in: %s', (error) => {
    expect(isOAuthAuthenticationError(error)).toBe(true);
    expect(readsAsMCPSignIn(error)).toBe(true);
  });

  it('still starts a sign-in for a server that answers 400 to a missing token', () => {
    const error = new StreamableHTTPError(
      400,
      'Error POSTing to endpoint: no authorization header',
    );
    expect(isOAuthAuthenticationError(error)).toBe(true);
  });

  it.each([undefined, null, 'HTTP 401', {}])(
    'ignores a thrown value without a message: %s',
    (v) => {
      expect(readsAsMCPSignIn(v)).toBe(false);
    },
  );
});

describe('MCP HTTP error response mapping', () => {
  it('maps API key rebinding errors without exposing credential material', () => {
    expect(getMCPErrorResponse(new MCPApiKeyReentryRequiredError(['url']))).toEqual({
      statusCode: 400,
      body: {
        error: 'MCP_API_KEY_REENTRY_REQUIRED',
        message: 'Re-enter apiKey.key when changing API key credential binding fields: url',
      },
    });
  });

  it('preserves legacy domain error behavior', () => {
    expect(getMCPErrorResponse(new Error('MCP_DOMAIN_NOT_ALLOWED: blocked.example.com'))).toEqual({
      statusCode: 403,
      body: {
        error: 'MCP_DOMAIN_NOT_ALLOWED',
        message: 'blocked.example.com',
      },
    });
  });

  it('ignores unrelated errors', () => {
    expect(getMCPErrorResponse(new Error('unrelated'))).toBeNull();
  });
});

describe('scheduled resource transport recovery', () => {
  it('retains an already classified resource denial', () => {
    const failure = new ScheduledMCPBearerError('resource_permission_denied', 'Files');
    expect(createScheduledMCPTransportError(failure, 'Files')).toBe(failure);
  });
  it.each([
    new MCPTransportAuthenticationError(403),
    new StreamableHTTPError(403, 'Forbidden'),
    new SseError(403, 'Forbidden', new ErrorEvent('error')),
    Object.assign(new Error('Resource denied'), { statusCode: 403 }),
  ])('maps a genuine resource 403 to restore_permission: %s', (error) => {
    expect(createScheduledMCPTransportError(error, 'Files', 'child')).toMatchObject({
      failure: {
        reason: 'resource_permission_denied',
        status: 'mcp_permission_denied',
        recovery: 'restore_permission',
        automaticReplay: false,
      },
      outcomes: [expect.objectContaining({ server: 'Files', agentId: 'child' })],
    });
  });
  it.each([
    new MCPTransportAuthenticationError(401),
    new UnauthorizedError(),
    new MCPAuthenticationRejectedError('Files', false, new MCPTransportAuthenticationError(401)),
    new MCPAuthenticationRejectedError('Files', false),
    new McpError(403, 'HTTP 403 invalid_token'),
    new Error('HTTP 403 Forbidden'),
  ])('does not infer permission denial from tool output or a normalized wrapper: %s', (error) => {
    expect(createScheduledMCPTransportError(error, 'Files')).toMatchObject({
      failure: {
        reason: 'credential_rejected',
        status: 'mcp_reauth_required',
        recovery: 'authorize',
      },
    });
  });
  it('uses the resource status behind a normalized rejection wrapper', () => {
    expect(
      createScheduledMCPTransportError(
        new MCPAuthenticationRejectedError(
          'Files',
          false,
          new MCPTransportAuthenticationError(403),
        ),
        'Files',
      ),
    ).toMatchObject({ failure: { reason: 'resource_permission_denied' } });
  });
});
