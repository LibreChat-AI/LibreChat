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
    app?.filters?.messages?.pii != null ||
    app?.filters?.agentInstructions?.pii != null ||
    app?.filters?.conversationStarters?.pii != null ||
    app?.filters?.skills?.pii != null ||
    app?.filters?.memories?.pii != null ||
    app?.filters?.files?.pii != null ||
    app?.filters?.toolArguments?.pii != null ||
    app?.filters?.modelParameters?.pii != null ||
    app?.filters?.actionMetadata?.pii != null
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

/** Replay can outlive the policy snapshot that admitted generation. */
export function isChatReplayRequest(method?: string, url?: string): boolean {
  if ((method !== 'GET' && method !== 'HEAD') || url == null) return false;
  const path = url.split('?', 1)[0];
  return /^\/api\/agents\/chat\/(?:fixed\/stream|stream|status)(?:\/|$)/i.test(path);
}

/** The inbound span starts before authentication can resolve the tenant's policy. */
export function isChatTelemetryCandidate(method?: string, url?: string): boolean {
  return (
    isChatReplayRequest(method, url) ||
    (method === 'POST' &&
      url != null &&
      /^\/api\/agents\/(?:chat(?:[/?]|$)|responses\/[^/?]+\/(?:review|cancel)(?:[/?]|$))/i.test(
        url,
      ))
  );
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
