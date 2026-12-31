import { ErrorTypes } from 'librechat-data-provider';
import { logger, tenantStorage, duplicateKeyFields } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { MongoServerError, ValidationError, CustomError } from '~/types';
import { MCPAuthenticationRefreshError, MCPAuthenticationRejectedError } from '~/mcp/errors';
import { buildTenantIsolationErrorLogContext } from './auth';
import { OpenIDReauthRequiredError } from '~/utils/oidc';

const handleDuplicateKeyError = (err: MongoServerError, res: Response) => {
  const fields = err.keyValue ? Object.keys(err.keyValue) : (duplicateKeyFields(err) ?? []);
  logger.warn('Duplicate key error', {
    mongoCode: err.code,
    fields,
  });
  const field = fields.length > 0 ? JSON.stringify(fields) : 'unknown';
  const code = 409;
  res
    .status(code)
    .send({ messages: `An document with that ${field} already exists.`, fields: field });
};

const handleValidationError = (err: ValidationError, res: Response) => {
  logger.error('Validation error:', err.errors);
  const errorMessages = Object.values(err.errors).map((el) => el.message);
  const fields = `${JSON.stringify(Object.values(err.errors).map((el) => el.path))}`;
  const code = 400;
  const messages =
    errorMessages.length > 1
      ? `${JSON.stringify(errorMessages.join(' '))}`
      : `${JSON.stringify(errorMessages)}`;

  res.status(code).send({ messages, fields });
};

/** Type guard for ValidationError */
function isValidationError(err: unknown): err is ValidationError {
  return err !== null && typeof err === 'object' && 'name' in err && err.name === 'ValidationError';
}

/** Type guard for MongoServerError (duplicate key) */
function isMongoServerError(err: unknown): err is MongoServerError {
  return err !== null && typeof err === 'object' && 'code' in err && err.code === 11000;
}

const BODY_PARSER_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  'entity.too.large': {
    status: 413,
    code: 'request_too_large',
    message: 'Request body is too large',
  },
  'parameters.too.many': {
    status: 413,
    code: 'too_many_parameters',
    message: 'Too many request parameters',
  },
  'charset.unsupported': {
    status: 415,
    code: 'unsupported_charset',
    message: 'Unsupported charset',
  },
  'encoding.unsupported': {
    status: 415,
    code: 'unsupported_encoding',
    message: 'Unsupported content encoding',
  },
  'request.aborted': {
    status: 400,
    code: 'request_aborted',
    message: 'Request aborted',
  },
  'request.size.invalid': {
    status: 400,
    code: 'request_size_invalid',
    message: 'Request size did not match content length',
  },
  'querystring.parse.rangeError': {
    status: 400,
    code: 'request_depth_exceeded',
    message: 'Request body nesting is too deep',
  },
  'entity.parse.failed': {
    status: 400,
    code: 'invalid_request_body',
    message: 'Invalid request body',
  },
  'entity.verify.failed': {
    status: 403,
    code: 'request_verification_failed',
    message: 'Request verification failed',
  },
};

function getBodyParserStatus(err: object): number | undefined {
  const status = 'status' in err && typeof err.status === 'number' ? err.status : undefined;
  const statusCode =
    'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : undefined;
  if (status !== undefined && statusCode !== undefined && status !== statusCode) {
    return undefined;
  }
  return status ?? statusCode;
}

/** Matches client-error objects emitted by body-parser / raw-body without echoing raw input. */
function getBodyParserError(
  err: unknown,
): { status: number; code: string; message: string } | undefined {
  if (err === null || typeof err !== 'object' || !('type' in err) || typeof err.type !== 'string') {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(BODY_PARSER_ERRORS, err.type)) {
    return undefined;
  }
  const status = getBodyParserStatus(err);
  if (status === undefined || status < 400 || status >= 500) {
    return undefined;
  }
  const entry = BODY_PARSER_ERRORS[err.type];
  if (err.type !== 'entity.verify.failed' && status !== entry.status) {
    return undefined;
  }
  return { status, code: entry.code, message: entry.message };
}

/** Type guard for CustomError with statusCode and body */
function isCustomError(err: unknown): err is CustomError {
  return err !== null && typeof err === 'object' && 'statusCode' in err && 'body' in err;
}

/** Type guard for a form with more text fields than its route accepts */
function isFormFieldError(err: Error): boolean {
  return err.name === 'MulterError' && 'code' in err && err.code === 'LIMIT_FIELD_COUNT';
}

/**
 * Builds an error that `ErrorController` relays to the client verbatim. `isCustomError` matches only
 * when both `statusCode` and `body` are present, so a plain `Error` falls through to a bare 500 and
 * its message never leaves the server log. Use this wherever the caller needs to see the reason.
 */
export const createCustomError = (statusCode: number, message: string): CustomError => {
  const error = new Error(message) as CustomError;
  error.statusCode = statusCode;
  error.body = { message };
  return error;
};

export const ErrorController = (
  err: Error | CustomError,
  req: Request,
  res: Response,
  next: NextFunction,
): Response | void => {
  try {
    if (!err) {
      return next();
    }
    const error = err as CustomError;

    if (
      (error.message === ErrorTypes.AUTH_FAILED || error.code === ErrorTypes.AUTH_FAILED) &&
      req.originalUrl &&
      req.originalUrl.includes('/oauth/') &&
      req.originalUrl.includes('/callback')
    ) {
      const domain = process.env.DOMAIN_CLIENT || 'http://localhost:3080';
      return res.redirect(`${domain}/login?redirect=false&error=${ErrorTypes.AUTH_FAILED}`);
    }

    if (isValidationError(error)) {
      return handleValidationError(error, res);
    }

    if (isMongoServerError(error)) {
      return handleDuplicateKeyError(error, res);
    }

    if (err instanceof OpenIDReauthRequiredError) {
      logger.warn('OpenID re-authentication required: ' + err.message);
      return res.status(401).send({ error: 'invalid_token', message: err.message });
    }

    if (err instanceof MCPAuthenticationRejectedError) {
      logger.warn('MCP bearer authentication rejected: ' + err.message);
      /** A remote credential rejection must not trigger the client's app-JWT retry interceptor. */
      return res.status(err.statusCode).send({
        error: 'invalid_token',
        code: err.code,
        message: err.message,
        retryable: err.retryable,
        connectionRefreshed: err.connectionRefreshed,
      });
    }

    if (err instanceof MCPAuthenticationRefreshError) {
      logger.warn('MCP bearer refresh temporarily unavailable: ' + err.message);
      return res.status(err.statusCode).send({
        code: err.code,
        message: err.message,
        retryable: err.retryable,
      });
    }

    /**
     * Matched before `isCustomError`: parse, parameter-limit, depth, and verify errors from
     * `body-parser` attach the raw request payload in `error.body`, which must never be sent back.
     */
    const bodyError = getBodyParserError(error);
    if (bodyError) {
      return res.status(bodyError.status).send({
        code: bodyError.code,
        message: bodyError.message,
      });
    }

    if (isCustomError(error) && error.statusCode && error.body) {
      return res.status(error.statusCode).send(error.body);
    }

    if (isFormFieldError(err)) {
      return res.status(400).send({ message: 'Too many form fields' });
    }

    const tenantIsolationContext = buildTenantIsolationErrorLogContext(req, err);
    if (tenantIsolationContext) {
      const { requestId, requestMethod, requestPath } = tenantStorage.getStore() ?? {};
      logger.error({
        message: 'Tenant-isolation request failed',
        ...tenantIsolationContext,
        ...(requestId && { request_id: requestId }),
        ...(requestMethod && { request_method: requestMethod }),
        ...(requestPath && { request_path: requestPath }),
      });
    } else {
      logger.error('ErrorController => error', err);
    }
    return res.status(500).send('An unknown error occurred.');
  } catch (processingError) {
    logger.error('ErrorController => processing error', processingError);
    return res.status(500).send('Processing error in ErrorController.');
  }
};
