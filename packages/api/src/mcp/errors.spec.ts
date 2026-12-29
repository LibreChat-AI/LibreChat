import { ErrorEvent } from 'eventsource';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { SdkError, SdkErrorCode, SseError, UnauthorizedError } from '@modelcontextprotocol/client';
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
  logMCPCallEnd,
} from './errors';
import { MCPQuestionError, MCPQuestionRefusedError } from './questions';
import { httpError } from './__tests__/helpers/httpError';
import { OboTokenResolutionError } from './oauth/obo';

describe('logMCPCallEnd', () => {
  const label = '[MCP][calendar][book]';
  const end = (error: unknown, stopped = false) => {
    const logger = { debug: jest.fn(), error: jest.fn() };
    const controller = new AbortController();
    if (stopped) controller.abort(new DOMException('Stopped', 'AbortError'));
    const cancelled = logMCPCallEnd({ error, label, logger, signal: controller.signal });
    return { cancelled, debug: logger.debug.mock.calls, errors: logger.error.mock.calls };
  };

  it('keeps a Stop and a question of the server out of the error log', () => {
    expect(end(new DOMException('Stopped', 'AbortError'), true)).toEqual({
      cancelled: true,
      debug: [[`${label} Tool call cancelled by user abort`]],
      errors: [],
    });
    const questions = [
      new MCPQuestionError({ server: 'calendar', questions: [] }, 'book'),
      new MCPQuestionRefusedError('calendar', 'book', 'more time than a call may take'),
    ];
    for (const question of questions) {
      expect(end(question)).toEqual({ cancelled: false, debug: [], errors: [] });
    }
  });

  it('logs a failure, also one in the moment of a Stop, and an abort nobody asked for', () => {
    const failure = new Error('refused');
    const errors = [[`${label} Error calling MCP tool:`, failure]];
    expect(end(failure)).toEqual({ cancelled: false, debug: [], errors });
    expect(end(failure, true)).toEqual({ cancelled: false, debug: [], errors });
    expect(end(new DOMException('timeout', 'AbortError')).errors).toHaveLength(1);
  });
});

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
    httpError(401, 'unauthorized'),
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
    httpError(500, 'downstream HTTP 401'),
  ])('does not infer transport rejection from tool codes or messages: %s', (error) => {
    expect(isMCPTransportAuthenticationError(error)).toBe(false);
  });
});

describe('sign-in classification', () => {
  const quoted = 'upstream said HTTP 401: OAuth authentication required, invalid_token';

  it.each([
    httpError(500, `Error POSTing to endpoint: ${quoted}`),
    httpError(503, `Error POSTing to endpoint: ${quoted}`),
    new SseError(502, quoted, new ErrorEvent('error')),
    new Error(`Error POSTing to endpoint (HTTP 500): ${quoted}`),
  ])('does not read a server failure that quotes a 401 as a sign-in: %s', (error) => {
    expect(isOAuthAuthenticationError(error)).toBe(false);
    expect(readsAsMCPSignIn(error)).toBe(false);
  });

  it.each([
    httpError(401, `Error POSTing to endpoint: ${quoted}`),
    httpError(403, `Error POSTing to endpoint: ${quoted}`),
    new SseError(401, 'Non-200 status code (401)', new ErrorEvent('error')),
    new Error('Error POSTing to endpoint (HTTP 401): no'),
    new Error(quoted),
    new SdkError(SdkErrorCode.ClientHttpUnexpectedContent, quoted),
  ])('still reads a refusal, or an error without a status, as a sign-in: %s', (error) => {
    expect(isOAuthAuthenticationError(error)).toBe(true);
    expect(readsAsMCPSignIn(error)).toBe(true);
  });

  it('still starts a sign-in for a server that answers 400 to a missing token', () => {
    const error = httpError(400, 'Error POSTing to endpoint: no authorization header');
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
    httpError(403, 'Forbidden'),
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
