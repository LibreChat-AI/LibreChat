import { randomUUID } from 'node:crypto';
import { EModelEndpoint } from 'librechat-data-provider';
import type { Request, RequestHandler, Response as HttpResponse } from 'express';
import type { ResponseOwner } from '@librechat/data-schemas';
import type { createBackgroundResponseService, BackgroundResponseResult } from './background';
import type { AgentRunConcurrency } from '../limits/runs';
import type { ServerRequest } from '~/types/http';
import { validateResponseRequest, sendResponsesErrorResponse } from './service';
import { createAgentRunEnvelope, AgentRunEnvelopeError } from '../envelope';
import { getBackgroundResponseWorkerRecord } from './worker';
import { responseTenantId } from './scope';

export interface BackgroundResponseHttpDependencies {
  /** Fail before any durable reservation; ordinary and worker execution do not use producer admission. */
  isAdmissionReady?: () => boolean;
  service: (req: Request) => ReturnType<typeof createBackgroundResponseService>;
  /** Foreground-only fallback; canonical background history remains journal-owned. */
  ordinary: { create: RequestHandler; retrieve: RequestHandler };
  /** Run concurrency: a newly queued response keeps the admitting request's slot. */
  runs?: Pick<AgentRunConcurrency, 'transfer' | 'release'>;
  onError: (error: unknown) => void;
}

function owner(req: Request): ResponseOwner | null {
  const user = (req as ServerRequest).user;
  return user?.id ? { userId: user.id, tenantId: responseTenantId(user.tenantId) } : null;
}

function isTerminal(result: BackgroundResponseResult): boolean {
  return (
    result.ok && ['completed', 'failed', 'incomplete', 'cancelled'].includes(result.response.status)
  );
}

function send(res: HttpResponse, result: BackgroundResponseResult, accepted = false): void {
  if (result.ok) return void res.status(accepted ? 202 : 200).json(result.response);
  return void sendResponsesErrorResponse(
    res,
    result.status,
    result.status === 404 ? 'Response not found.' : 'The response request could not be accepted.',
    result.status === 404 ? 'not_found' : 'invalid_request',
    result.code,
  );
}

/** Install behind the existing remote auth, terms, config and feature/Agent permission checks. */
export function createBackgroundResponseHttpHandlers(deps: BackgroundResponseHttpDependencies): {
  create: RequestHandler;
  retrieve: RequestHandler;
  cancel: RequestHandler;
} {
  const unavailable = (res: HttpResponse, error: unknown) => {
    deps.onError(error);
    return void sendResponsesErrorResponse(
      res,
      503,
      'Response service is unavailable.',
      'server_error',
      'response_service_unavailable',
    );
  };
  return {
    create: async (req, res, next) => {
      if (getBackgroundResponseWorkerRecord(req) || req.body?.background !== true)
        return deps.ordinary.create(req, res, next);
      if (deps.isAdmissionReady?.() === false)
        return void sendResponsesErrorResponse(
          res,
          503,
          'Response service is unavailable.',
          'server_error',
          'response_service_unavailable',
        );
      const validation = validateResponseRequest(req.body, {
        toolSchemaLimits: (req as ServerRequest).config?.endpoints?.[EModelEndpoint.agents]
          ?.responsesToolSchemaLimits,
      });
      if (!validation.valid || !validation.request)
        return void sendResponsesErrorResponse(
          res,
          400,
          validation.error ?? 'Invalid response request.',
          'invalid_request',
        );
      const principal = owner(req);
      const key = (req as Request & { apiKeyId?: { toString(): string } }).apiKeyId;
      if (!principal || !key)
        return void sendResponsesErrorResponse(
          res,
          400,
          'Background execution requires an Agent API key.',
          'invalid_request',
          'background_api_key_required',
        );
      const idempotency = req.headers['idempotency-key'];
      if (idempotency != null && typeof idempotency !== 'string')
        return void sendResponsesErrorResponse(
          res,
          400,
          'Invalid Idempotency-Key.',
          'invalid_request',
        );
      try {
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: randomUUID(),
          receivedAt: Date.now(),
          principal: { id: principal.userId, tenantId: principal.tenantId },
          payload: validation.request,
        });
        const result = await deps.service(req).create(envelope, idempotency, key.toString());
        // Only queued work takes the request's slot. A replay of a running or paused response
        // leaves the request's own slot to be freed when the request ends.
        if (result.ok && result.response.status === 'queued')
          await deps.runs?.transfer(req, result.response.id);
        return send(res, result, true);
      } catch (error) {
        if (error instanceof AgentRunEnvelopeError)
          return void sendResponsesErrorResponse(
            res,
            400,
            'Invalid response request.',
            'invalid_request',
          );
        return unavailable(res, error);
      }
    },
    retrieve: async (req, res, next) => {
      const principal = owner(req);
      if (!principal)
        return void sendResponsesErrorResponse(res, 401, 'Unauthorized', 'invalid_request');
      try {
        const result = await deps.service(req).lookup(principal, req.params.id);
        if (result == null) return deps.ordinary.retrieve(req, res, next);
        return send(res, result);
      } catch (error) {
        return unavailable(res, error);
      }
    },
    cancel: async (req, res) => {
      const principal = owner(req);
      if (!principal)
        return void sendResponsesErrorResponse(res, 401, 'Unauthorized', 'invalid_request');
      try {
        const result = await deps.service(req).cancel(principal, req.params.id);
        if (isTerminal(result)) await deps.runs?.release(principal.userId, req.params.id);
        return send(res, result);
      } catch (error) {
        return unavailable(res, error);
      }
    },
  };
}
