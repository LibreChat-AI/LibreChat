import express from 'express';
import request from 'supertest';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { ValidationError, MongoServerError, CustomError } from '~/types';
import { MCPAuthenticationRefreshError, MCPAuthenticationRejectedError } from '~/mcp/errors';
import { ErrorController, createCustomError } from './error';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { handleJsonParseError } from './json';

// Mock the logger
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('ErrorController', () => {
  let mockReq: Request;
  let mockRes: Response;
  let mockNext: jest.Mock;

  beforeEach(() => {
    mockReq = {
      originalUrl: '',
    } as Request;
    mockRes = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
    } as unknown as Response;
    (logger.error as jest.Mock).mockClear();
    mockNext = jest.fn();
  });

  describe('ValidationError handling', () => {
    it('should handle ValidationError with single error', () => {
      const validationError = {
        name: 'ValidationError',
        message: 'Validation error',
        errors: {
          email: { message: 'Email is required', path: 'email' },
        },
      } as ValidationError;

      ErrorController(validationError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.send).toHaveBeenCalledWith({
        messages: '["Email is required"]',
        fields: '["email"]',
      });
      expect(logger.error).toHaveBeenCalledWith('Validation error:', validationError.errors);
    });

    it('should handle ValidationError with multiple errors', () => {
      const validationError = {
        name: 'ValidationError',
        message: 'Validation error',
        errors: {
          email: { message: 'Email is required', path: 'email' },
          password: { message: 'Password is required', path: 'password' },
        },
      } as ValidationError;

      ErrorController(validationError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.send).toHaveBeenCalledWith({
        messages: '"Email is required Password is required"',
        fields: '["email","password"]',
      });
      expect(logger.error).toHaveBeenCalledWith('Validation error:', validationError.errors);
    });

    it('should handle ValidationError with empty errors object', () => {
      const validationError = {
        name: 'ValidationError',
        errors: {},
      } as ValidationError;

      ErrorController(validationError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.send).toHaveBeenCalledWith({
        messages: '[]',
        fields: '[]',
      });
    });
  });

  describe('Duplicate key error handling', () => {
    it('should handle duplicate key error (code 11000)', () => {
      const duplicateKeyError = {
        name: 'MongoServerError',
        message: 'Duplicate key error',
        code: 11000,
        keyValue: { email: 'test@example.com' },
        errmsg:
          'E11000 duplicate key error collection: test.users index: email_1 dup key: { email: "test@example.com" }',
      } as MongoServerError;

      ErrorController(duplicateKeyError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.send).toHaveBeenCalledWith({
        messages: 'An document with that ["email"] already exists.',
        fields: '["email"]',
      });
      expect(logger.warn).toHaveBeenCalledWith('Duplicate key error', {
        mongoCode: 11000,
        fields: ['email'],
      });
      expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain(
        'test@example.com',
      );
    });

    it('should handle duplicate key error with multiple fields', () => {
      const duplicateKeyError = {
        name: 'MongoServerError',
        message: 'Duplicate key error',
        code: 11000,
        keyValue: { email: 'test@example.com', username: 'testuser' },
        errmsg:
          'E11000 duplicate key error collection: test.users index: email_1 dup key: { email: "test@example.com" }',
      } as MongoServerError;

      ErrorController(duplicateKeyError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.send).toHaveBeenCalledWith({
        messages: 'An document with that ["email","username"] already exists.',
        fields: '["email","username"]',
      });
      expect(logger.warn).toHaveBeenCalledWith('Duplicate key error', {
        mongoCode: 11000,
        fields: ['email', 'username'],
      });
    });
  });

  describe('SyntaxError handling', () => {
    it('should handle errors with statusCode and body', () => {
      const syntaxError = {
        statusCode: 400,
        body: 'Invalid JSON syntax',
      } as CustomError;

      ErrorController(syntaxError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.send).toHaveBeenCalledWith('Invalid JSON syntax');
    });

    it('should handle errors with different statusCode and body', () => {
      const customError = {
        statusCode: 422,
        body: { error: 'Unprocessable entity' },
      } as CustomError;

      ErrorController(customError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(422);
      expect(mockRes.send).toHaveBeenCalledWith({ error: 'Unprocessable entity' });
    });

    it('should handle error with statusCode but no body', () => {
      const partialError = {
        statusCode: 400,
      } as CustomError;

      ErrorController(partialError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
    });

    it('should handle error with body but no statusCode', () => {
      const partialError = {
        body: 'Some error message',
      } as CustomError;

      ErrorController(partialError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
    });
  });

  describe('createCustomError', () => {
    it('should build an Error carrying the status and a message body', () => {
      const error = createCustomError(415, 'Unsupported file type: application/x-shellscript');

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Unsupported file type: application/x-shellscript');
      expect(error.statusCode).toBe(415);
      expect(error.body).toEqual({ message: 'Unsupported file type: application/x-shellscript' });
    });

    it('should reach the client through ErrorController instead of a bare 500', () => {
      ErrorController(createCustomError(415, 'Unsupported file type'), mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(415);
      expect(mockRes.send).toHaveBeenCalledWith({ message: 'Unsupported file type' });
    });

    it('should be the piece a plain Error lacks, which falls through to 500', () => {
      ErrorController(new Error('Unsupported file type'), mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
    });
  });

  describe('Body parser error handling', () => {
    it.each([
      ['entity.too.large', 413, 'request_too_large', 'Request body is too large', undefined],
      [
        'parameters.too.many',
        413,
        'too_many_parameters',
        'Too many request parameters',
        'a=1&b=<raw-payload>',
      ],
      ['charset.unsupported', 415, 'unsupported_charset', 'Unsupported charset', undefined],
      [
        'encoding.unsupported',
        415,
        'unsupported_encoding',
        'Unsupported content encoding',
        undefined,
      ],
      ['request.aborted', 400, 'request_aborted', 'Request aborted', undefined],
      [
        'request.size.invalid',
        400,
        'request_size_invalid',
        'Request size did not match content length',
        undefined,
      ],
      [
        'querystring.parse.rangeError',
        400,
        'request_depth_exceeded',
        'Request body nesting is too deep',
        'a[b]=<raw-payload>',
      ],
      [
        'entity.parse.failed',
        400,
        'invalid_request_body',
        'Invalid request body',
        '{"bad": <raw-payload>}',
      ],
      [
        'entity.verify.failed',
        403,
        'request_verification_failed',
        'Request verification failed',
        '<raw-payload>',
      ],
    ])(
      'answers %s with %i and a fixed code/message without echoing body or logging an error',
      (type, status, code, message, rawBody) => {
        const error = Object.assign(new Error('raw parser detail <secret>'), {
          status,
          statusCode: status,
          type,
          ...(rawBody !== undefined ? { body: rawBody } : {}),
        });

        ErrorController(error, mockReq, mockRes, mockNext);

        expect(mockRes.status).toHaveBeenCalledWith(status);
        expect(mockRes.send).toHaveBeenCalledWith({ code, message });
        expect(JSON.stringify((mockRes.send as jest.Mock).mock.calls)).not.toContain('raw-payload');
        expect(JSON.stringify((mockRes.send as jest.Mock).mock.calls)).not.toContain('secret');
        expect(logger.error).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['library error carrying a 4xx status', { status: 413, statusCode: 413 }],
      [
        'library error carrying an unrelated type',
        { status: 400, statusCode: 400, type: 'invalid_request_error' },
      ],
      [
        'raw-body stream encoding bug',
        { status: 500, statusCode: 500, type: 'stream.encoding.set' },
      ],
      [
        'raw-body unreadable stream bug',
        { status: 500, statusCode: 500, type: 'stream.not.readable' },
      ],
      [
        'body-parser type with a 5xx status',
        { status: 500, statusCode: 500, type: 'entity.too.large' },
      ],
    ])('keeps %s as a 500 server error', (_label, props) => {
      const error = Object.assign(new Error('Internal failure'), props);

      ErrorController(error, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
      expect(logger.error).toHaveBeenCalledWith('ErrorController => error', error);
    });

    it('returns 4xx JSON through the real Express body parser middleware chain', async () => {
      const app = express();
      app.use(express.json({ limit: '256b' }));
      app.use(express.urlencoded({ extended: true, limit: '256b', parameterLimit: 3 }));
      app.use(handleJsonParseError);
      app.post('/api/artifacts', (_req, res) => {
        res.json({ ok: true });
      });
      app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
        ErrorController(err, req, res, next);
      });

      const largeJson = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ content: 'x'.repeat(300) }));
      expect(largeJson.status).toBe(413);
      expect(largeJson.body).toEqual({
        code: 'request_too_large',
        message: 'Request body is too large',
      });

      const largeForm = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(`content=${'x'.repeat(300)}`);
      expect(largeForm.status).toBe(413);
      expect(largeForm.body).toEqual({
        code: 'request_too_large',
        message: 'Request body is too large',
      });

      const brokenJson = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/json')
        .send('{"broken": <payload>}');
      expect(brokenJson.status).toBe(400);
      expect(brokenJson.body).toEqual({
        error: 'Invalid JSON format',
        message: 'The request body contains malformed JSON',
      });

      const badCharset = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/json; charset=latin1')
        .send('{"ok":true}');
      expect(badCharset.status).toBe(415);
      expect(badCharset.body).toEqual({
        code: 'unsupported_charset',
        message: 'Unsupported charset',
      });

      const badEncoding = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'unsupported-codec')
        .send('{"ok":true}');
      expect(badEncoding.status).toBe(415);
      expect(badEncoding.body).toEqual({
        code: 'unsupported_encoding',
        message: 'Unsupported content encoding',
      });

      const tooManyParams = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send('a=1&b=2&c=3&d=<raw-payload>');
      expect(tooManyParams.status).toBe(413);
      expect(tooManyParams.headers['content-type']).toMatch(/application\/json/);
      expect(tooManyParams.body).toEqual({
        code: 'too_many_parameters',
        message: 'Too many request parameters',
      });
      expect(tooManyParams.text).not.toContain('raw-payload');

      const tooDeep = await request(app)
        .post('/api/artifacts')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(`a${'[b]'.repeat(33)}=<raw-payload>`);
      expect(tooDeep.status).toBe(400);
      expect(tooDeep.headers['content-type']).toMatch(/application\/json/);
      expect(tooDeep.body).toEqual({
        code: 'request_depth_exceeded',
        message: 'Request body nesting is too deep',
      });
      expect(tooDeep.text).not.toContain('raw-payload');

      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  it('should answer 400 for a form with too many fields', () => {
    const error = Object.assign(new Error('Too many fields'), {
      name: 'MulterError',
      code: 'LIMIT_FIELD_COUNT',
    });

    ErrorController(error, mockReq, mockRes, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(400);
    expect(mockRes.send).toHaveBeenCalledWith({ message: 'Too many form fields' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  describe('OpenIDReauthRequiredError handling', () => {
    it('should map a re-auth error to a 401 carrying the actionable message', () => {
      const error = new OpenIDReauthRequiredError(
        'OpenID token is expired or unavailable; re-authentication is required to resolve {{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
      );

      ErrorController(error, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockRes.send).toHaveBeenCalledWith({
        error: 'invalid_token',
        message:
          'OpenID token is expired or unavailable; re-authentication is required to resolve {{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
      });
    });

    it('should carry a 401 statusCode for callers that read the status directly', () => {
      expect(new OpenIDReauthRequiredError('re-auth').statusCode).toBe(401);
    });

    it('should not fall through to the bare 500 path', () => {
      ErrorController(new OpenIDReauthRequiredError('re-auth'), mockReq, mockRes, mockNext);

      expect(mockRes.status).not.toHaveBeenCalledWith(500);
      expect(mockRes.send).not.toHaveBeenCalledWith('An unknown error occurred.');
    });
  });

  describe('MCPAuthenticationRejectedError handling', () => {
    it('projects rejection without triggering the app-auth 401 retry interceptor', () => {
      const error = new MCPAuthenticationRejectedError('private-mcp', true);

      ErrorController(error, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(error.statusCode).toBe(403);
      expect(mockRes.send).toHaveBeenCalledWith({
        error: 'invalid_token',
        code: 'MCP_AUTHENTICATION_REJECTED',
        message: error.message,
        retryable: true,
        connectionRefreshed: true,
      });
    });
  });

  describe('MCPAuthenticationRefreshError handling', () => {
    it('returns a retryable service-unavailable response', () => {
      const error = new MCPAuthenticationRefreshError(new Error('identity provider unavailable'));

      ErrorController(error, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(503);
      expect(mockRes.send).toHaveBeenCalledWith({
        code: 'MCP_AUTHENTICATION_REFRESH_FAILED',
        message: error.message,
        retryable: true,
      });
    });
  });

  describe('Unknown error handling', () => {
    it('should handle unknown errors', () => {
      const unknownError = new Error('Some unknown error');

      ErrorController(unknownError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
      expect(logger.error).toHaveBeenCalledWith('ErrorController => error', unknownError);
    });

    it('should handle errors with code other than 11000', () => {
      const mongoError = {
        code: 11100,
        message: 'Some MongoDB error',
      } as MongoServerError;

      ErrorController(mongoError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('An unknown error occurred.');
      expect(logger.error).toHaveBeenCalledWith('ErrorController => error', mongoError);
    });

    it('emits a structured, joinable event for tenant-isolation errors', () => {
      Object.assign(mockReq, {
        id: 'request-123',
        method: 'GET',
        originalUrl: '/api/banner?access_token=secret-token',
      });
      const tenantError = new Error(
        '[TenantIsolation] Query attempted without tenant context in strict mode',
      );

      ErrorController(tenantError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(logger.error).toHaveBeenCalledWith({
        message: 'Tenant-isolation request failed',
        event_name: 'tenant_isolation_error',
        error_category: 'tenant_isolation',
        error_signature: 'missing_query_context',
        response_status: 500,
        request_id: 'request-123',
        request_method: 'GET',
        request_path: '/api/banner',
      });
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain('secret-token');
    });

    it('preserves the captured router mount for tenant-isolation errors', () => {
      Object.assign(mockReq, {
        id: 'request-123',
        method: 'GET',
        baseUrl: '/api',
        route: { path: '/:id' },
        originalUrl: '/api/convos/conversation-123?access_token=secret-token',
      });
      const tenantError = new Error(
        '[TenantIsolation] Query attempted without tenant context in strict mode',
      );

      tenantStorage.run(
        {
          requestId: 'request-123',
          requestMethod: 'GET',
          requestPath: '/api/convos',
        },
        () => ErrorController(tenantError, mockReq, mockRes, mockNext),
      );

      expect(logger.error).toHaveBeenCalledWith({
        message: 'Tenant-isolation request failed',
        event_name: 'tenant_isolation_error',
        error_category: 'tenant_isolation',
        error_signature: 'missing_query_context',
        response_status: 500,
        request_id: 'request-123',
        request_method: 'GET',
        request_path: '/api/convos',
      });
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(
        'conversation-123',
      );
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain('secret-token');
    });
  });

  describe('Catch block handling', () => {
    it('should handle errors when logger.error throws', () => {
      // Mock logger to throw on the first call, succeed on the second
      (logger.error as jest.Mock)
        .mockImplementationOnce(() => {
          throw new Error('Logger error');
        })
        .mockImplementation(() => {});

      const testError = new Error('Test error');

      ErrorController(testError, mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.send).toHaveBeenCalledWith('Processing error in ErrorController.');
      expect(logger.error).toHaveBeenCalledTimes(2);
    });
  });
});
