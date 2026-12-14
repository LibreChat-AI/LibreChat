import { isRetiredEndpoint } from 'librechat-data-provider';
import type { RequestHandler } from 'express';

export function withRetiredEndpointGuard(handle: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const { endpoint, endpointType } = req.body ?? {};
    if (
      (typeof endpoint === 'string' && isRetiredEndpoint(endpoint)) ||
      (typeof endpointType === 'string' && isRetiredEndpoint(endpointType))
    ) {
      res.status(410).json({ message: 'This chat endpoint has been retired' });
      return;
    }
    return handle(req, res, next);
  };
}
