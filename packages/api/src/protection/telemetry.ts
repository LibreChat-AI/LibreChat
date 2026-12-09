import { parse } from 'node:url';
import { context, trace } from '@opentelemetry/api';
import { decideDestinationWrite } from 'librechat-data-provider';
import { suppressTracing, unsuppressTracing } from '@opentelemetry/core';
import { getProtectedTelemetryScope, withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';

function hasChatProtection(app?: AppConfig): boolean {
  return (
    app?.config?.outputProtection !== undefined ||
    app?.messageFilter?.pii != null ||
    Object.values(app?.filters ?? {}).some((source) => source?.pii != null)
  );
}

export function protectsChatTelemetry(app?: AppConfig): boolean {
  return getProtectedTelemetryScope() != null || hasChatProtection(app);
}

/** No protected trace adapter currently owns both a metadata projection and an authorized TTL. */
export function allowsProtectedTrace(tenantId?: string, writeId?: string): boolean {
  return decideDestinationWrite({
    destination: 'trace_export',
    scope: 'central',
    binding: {
      tenantId: tenantId ?? getProtectedTelemetryScope()?.tenantId ?? '',
      scopeId: '',
      writeId: writeId ?? '',
    },
    source: 'system_metadata',
    payload: 'safe_metadata',
  }).ok;
}

const replayPath = /^\/api\/agents\/chat\/(?:fixed\/stream|stream|status)(?:\/|$)/i;
const submissionPath =
  /^\/api\/agents\/(?:chat(?:\/|$)|responses\/[^/]+\/(?:review|cancel)(?:\/|$))/i;

function requestPath(url?: string): string {
  if (url == null) return '';
  // Match Express's origin-form fast path and legacy parser for absolute-form targets.
  if (url.startsWith('/') && !/[#\s]/.test(url)) return url.split('?', 1)[0];
  try {
    return parse(url).pathname ?? '';
  } catch {
    return '';
  }
}

/** Replay can outlive the policy snapshot that admitted generation. */
export function isChatReplayRequest(method?: string, url?: string): boolean {
  return (method === 'GET' || method === 'HEAD') && replayPath.test(requestPath(url));
}

/** The inbound span starts before authentication can resolve the tenant's policy. */
export function isChatTelemetryCandidate(method?: string, url?: string): boolean {
  return method === 'POST'
    ? submissionPath.test(requestPath(url))
    : isChatReplayRequest(method, url);
}

export const protectChatReplayTelemetry: RequestHandler = (req, _res, next) => {
  if (!isChatReplayRequest(req.method, req.originalUrl)) return next();
  const active = context.active();
  const scoped = allowsProtectedTrace() ? active : suppressTracing(trace.deleteSpan(active));
  return withProtectedTelemetryScope({}, () => context.with(scoped, next));
};

/** Use the existing strict config read; do not enter a content consumer while it is pending. */
export function protectChatTelemetry(loadConfig: RequestHandler): RequestHandler {
  return (
    req: Parameters<RequestHandler>[0] & {
      config?: AppConfig;
      user?: { tenantId?: string };
    },
    res,
    next,
  ) => {
    if (req.method !== 'POST' || getProtectedTelemetryScope() != null) {
      return loadConfig(req, res, next);
    }
    const tenantId = req.user?.tenantId;
    const active = context.active();
    const scoped = allowsProtectedTrace(tenantId)
      ? active
      : suppressTracing(trace.deleteSpan(active));
    return withProtectedTelemetryScope({ tenantId }, () =>
      context.with(scoped, () =>
        loadConfig(req, res, (error?: unknown) => {
          if (error != null) {
            return next(error);
          }
          if (req.config == null) {
            return next(new Error('Effective app configuration unavailable'));
          }
          if (hasChatProtection(req.config)) {
            return next();
          }
          const ordinary = isChatTelemetryCandidate(req.method, req.originalUrl)
            ? unsuppressTracing(active)
            : active;
          return withProtectedTelemetryScope(undefined, () => context.with(ordinary, next));
        }),
      ),
    );
  };
}
