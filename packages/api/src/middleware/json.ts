import { logger } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import { messagesError } from '~/agents/anthropic/transport';

/**
 * Middleware to handle JSON parsing errors from express.json()
 * Prevents user input from being reflected in error messages (XSS prevention)
 *
 * This middleware should be placed immediately after express.json() middleware.
 *
 * @param err - Error object from express.json()
 * @param req - Express request object
 * @param res - Express response object
 * @param next - Express next function
 *
 * @example
 * app.use(express.json({ limit: '3mb' }));
 * app.use(handleJsonParseError);
 */
export function handleJsonParseError(
  err: Error & { status?: number; type?: string; body?: unknown },
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (
    req.method === 'POST' &&
    req.path.toLowerCase().replace(/\/$/, '') === '/api/agents/v1/messages'
  ) {
    if (err.type === 'entity.too.large' && err.status === 413) {
      res.status(413).json(messagesError(413, 'Request body exceeds the JSON size limit.'));
      return;
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      res.status(400).json(messagesError(400, 'The request body contains malformed JSON.'));
      return;
    }
  }
  if (err.type === 'entity.too.large' && err.status === 413 && req.method === 'POST') {
    const path = req.path.toLowerCase().replace(/\/$/, '');
    const chat = path === '/api/agents/v1/chat/completions';
    if (chat || path === '/api/agents/v1/responses') {
      res.status(413).json({
        error: {
          message:
            'Request body exceeds the JSON size limit. Use a stored file_id for larger documents.',
          type: chat ? 'invalid_request_error' : 'invalid_request',
          code: 'request_too_large',
          param: null,
        },
      });
      return;
    }
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    logger.warn('[JSON Parse Error] Invalid JSON received', {
      path: req.path,
      method: req.method,
      ip: req.ip,
    });

    res.status(400).json({
      error: 'Invalid JSON format',
      message: 'The request body contains malformed JSON',
    });
    return;
  }

  next(err);
}
