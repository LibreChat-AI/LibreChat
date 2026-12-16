import {
  context,
  isSpanContextValid,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import type { Attributes, Context, Span } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import {
  createRedisRequestTelemetry,
  finishRedisRequestTelemetry,
  runWithRedisRequestTelemetry,
} from '~/cache/redisTelemetry';
import { getDeferredArrival, getTelemetryRequestSpan, setTelemetryRequestSpan } from './requests';
import { getErrorType, getSafeSpanException } from './safeException';
import { CONFIG_DIGEST_ATTRIBUTE, getConfigDigest } from './digest';
import { DEFAULT_HEALTH_PATH } from './config';

const CLIENT_CLOSED_REQUEST_STATUS_CODE = 499;

type TelemetryRequest = Request<unknown> & { user?: { id?: string; tenantId?: string } };

type ExpressErrorValue =
  | Error
  | string
  | number
  | boolean
  | bigint
  | symbol
  | object
  | null
  | undefined;

function getUserId(req: TelemetryRequest): string | undefined {
  return req.user?.id;
}

function getTenantId(req: TelemetryRequest): string | undefined {
  return req.user?.tenantId;
}

function isHealthPath(req: TelemetryRequest): boolean {
  return req.path === DEFAULT_HEALTH_PATH;
}

function isApiPath(req: TelemetryRequest): boolean {
  return req.path === '/api' || req.path.startsWith('/api/');
}

function getRoutePath(req: TelemetryRequest): string {
  const routePath = req.route?.path;
  if (typeof routePath === 'string') {
    return `${req.baseUrl}${routePath}`;
  }

  if (isHealthPath(req)) {
    return '/health';
  }

  if (isApiPath(req)) {
    return '/api/*';
  }

  return 'spa_fallback';
}

function setIdentityAttributes(span: Span, req: TelemetryRequest): void {
  const userId = getUserId(req);
  const tenantId = getTenantId(req);

  if (!userId && !tenantId) {
    return;
  }

  const attributes: Attributes = {};

  if (userId) {
    attributes['enduser.id'] = userId;
  }

  if (tenantId) {
    attributes['librechat.tenant.id'] = tenantId;
  }

  span.setAttributes(attributes);
}

function setCompletionAttributes(
  span: Span,
  req: TelemetryRequest,
  res: Response,
  aborted = false,
): void {
  const statusCode = aborted ? CLIENT_CLOSED_REQUEST_STATUS_CODE : res.statusCode;
  const routePath = getRoutePath(req);
  const attributes: Attributes = {
    'http.route': routePath,
    'http.response.status_code': statusCode,
  };

  if (aborted) {
    attributes['librechat.request.aborted'] = true;
  }

  setIdentityAttributes(span, req);
  span.setAttributes(attributes);

  if (aborted || statusCode >= 500) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
}

export function telemetryMiddleware(
  req: TelemetryRequest,
  res: Response,
  next: NextFunction,
): void {
  if (isHealthPath(req)) {
    next();
    return;
  }

  const span = getTelemetryRequestSpan(req) ?? trace.getActiveSpan();
  if (!span) {
    next();
    return;
  }

  const attributes: Attributes = { 'http.request.method': req.method };
  const configDigest = getConfigDigest();
  if (configDigest) {
    attributes[CONFIG_DIGEST_ATTRIBUTE] = configDigest;
  }
  span.setAttributes(attributes);
  const redisTelemetry = createRedisRequestTelemetry(span);

  let completed = false;
  const complete = () => {
    if (completed) {
      return;
    }
    completed = true;
    finishRedisRequestTelemetry(redisTelemetry);
    setCompletionAttributes(span, req, res);
  };

  const close = () => {
    if (completed) {
      return;
    }
    completed = true;
    finishRedisRequestTelemetry(redisTelemetry);
    setCompletionAttributes(span, req, res, !res.writableEnded);
  };

  res.once('finish', complete);
  res.once('close', close);
  runWithRedisRequestTelemetry(redisTelemetry, next);
}

/**
 * Opens the inbound span the HTTP instrumentation withheld from a chat request, and continues
 * inside it. Call only once the tenant's policy allows host telemetry. Work that outlives the
 * response keeps this context, so the whole turn shares one trace. A request that passes the
 * gate again already has its span and keeps it.
 */
export function runWithRequestSpan(
  req: TelemetryRequest,
  res: Response,
  parent: Context,
  next: () => void,
): void {
  const current = trace.getSpanContext(parent);
  if (current && isSpanContextValid(current)) {
    context.with(parent, next);
    return;
  }

  const inbound = propagation.extract(parent, req.headers);
  const span = trace
    .getTracer('librechat.telemetry')
    .startSpan(req.method, { kind: SpanKind.SERVER, startTime: getDeferredArrival(req) }, inbound);
  const scope = trace.setSpan(inbound, span);
  if (!span.isRecording()) {
    context.with(scope, next);
    return;
  }

  setTelemetryRequestSpan(req, span);
  const end = () => {
    if (req.route) {
      span.updateName(`${req.method} ${getRoutePath(req)}`);
    }
    span.end();
  };
  context.with(scope, () =>
    telemetryMiddleware(req, res, () => {
      if (res.destroyed) {
        /** The client left while policy was loading, so `close` has already fired. */
        setCompletionAttributes(span, req, res, !res.writableEnded);
        end();
      } else {
        res.once('close', end);
      }
      next();
    }),
  );
}

export function telemetryErrorMiddleware(
  err: ExpressErrorValue,
  req: TelemetryRequest,
  _res: Response,
  next: NextFunction,
): void {
  const span = getTelemetryRequestSpan(req) ?? trace.getActiveSpan();
  if (span) {
    const routePath = getRoutePath(req);
    if (err) {
      span.recordException(getSafeSpanException(err));
    }
    span.setStatus({ code: SpanStatusCode.ERROR });
    setIdentityAttributes(span, req);
    span.setAttributes({
      'error.type': getErrorType(err),
      'http.route': routePath,
    });
  }

  next(err);
}
