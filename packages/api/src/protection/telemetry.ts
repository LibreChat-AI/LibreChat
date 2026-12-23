import { parse } from 'node:url';
import { context, trace } from '@opentelemetry/api';
import { suppressTracing, unsuppressTracing } from '@opentelemetry/core';
import { decideDestinationWrite, destinationPolicyVersion } from 'librechat-data-provider';
import { getProtectedTelemetryScope, withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import { runWithRequestSpan } from '~/telemetry/middleware';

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

/** Where a protected chat's masked trace is about to be written. */
export interface TraceWrite {
  readonly scope: 'tenant' | 'central';
  /** The tenant's Langfuse destination, or the deployment's central one. */
  readonly scopeId: string;
  readonly tenantId?: string;
  readonly traceId: string;
  /** Whether the exporter's mask is installed for this exact trace. */
  readonly masked: boolean;
}

/**
 * Whether a protected chat's content may reach a trace destination. A trace
 * mixes what the user sent, what the model answered and what tools returned,
 * so every one of them must be admitted as masked text. The host's own
 * OpenTelemetry spans are not this: `allowsProtectedTrace` still decides those.
 */
export function allowsProtectedTraceContent(write: TraceWrite): boolean {
  const binding = {
    tenantId: write.tenantId ? `tenant:${write.tenantId}` : 'standalone',
    scopeId: write.scopeId,
    writeId: write.traceId,
  };
  return (['user_message', 'assistant_reply', 'tool_result'] as const).every((source) => {
    const target = {
      destination: 'trace_export',
      scope: write.scope,
      binding,
      source,
      payload: 'masked_text',
    } as const;
    return decideDestinationWrite(target, {
      ...target,
      version: destinationPolicyVersion,
      proof: write.masked ? 'redacted' : 'unavailable',
    }).ok;
  });
}

const replayPath =
  /^\/api\/(?:agents\/chat\/(?:fixed\/stream|stream|status)(?:\/|$)|schedules\/runs\/[^/]+\/stream\/?$)/i;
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

/** Express accepts decoded search keys; classify before authentication or query inspection. */
export function isSearchTelemetryCandidate(method?: string, url?: string): boolean {
  if ((method !== 'GET' && method !== 'HEAD') || url == null) return false;
  // The mount consumes one slash; the root route accepts one optional trailing slash.
  if (!/^\/api\/(?:messages|convos)\/{0,2}$/i.test(requestPath(url))) return false;
  const query = url.indexOf('?');
  if (query < 0) return false;
  for (const key of new URLSearchParams(url.slice(query + 1)).keys()) {
    if (key === 'search' || key.startsWith('search[')) return true;
  }
  return false;
}

export const protectSearchTelemetry: RequestHandler = (req, _res, next) => {
  if (!isSearchTelemetryCandidate(req.method, req.originalUrl)) return next();
  return runWithReplayProtection(next);
};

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

export function runWithReplayProtection<T>(run: () => T): T {
  const active = context.active();
  const scoped = allowsProtectedTrace() ? active : suppressTracing(trace.deleteSpan(active));
  return withProtectedTelemetryScope({}, () => context.with(scoped, run));
}

export const protectChatReplayTelemetry: RequestHandler = (req, _res, next) => {
  if (!isChatReplayRequest(req.method, req.originalUrl)) return next();
  return runWithReplayProtection(next);
};

/** Socket and transport callbacks can be invoked outside the registering request. */
export function bindProtectedTelemetry<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const scope = getProtectedTelemetryScope();
  if (scope == null) return callback;
  const active = context.active();
  return (...args) =>
    withProtectedTelemetryScope(scope, () => context.with(active, callback, undefined, ...args));
}

/** Use the existing strict config read; do not enter a content consumer while it is pending. */
export function protectChatTelemetry(
  loadConfig: RequestHandler,
  onSettled?: RequestHandler,
): RequestHandler {
  return (
    req: Parameters<RequestHandler>[0] & {
      config?: AppConfig;
      user?: { tenantId?: string };
    },
    res,
    next,
  ) => {
    if (req.method !== 'POST') return loadConfig(req, res, next);
    const existing = getProtectedTelemetryScope();
    const proceed = (error?: unknown) => {
      if (onSettled == null) return next(error);
      return onSettled(req, res, (failure?: unknown) => next(error ?? failure));
    };
    const tenantId = req.user?.tenantId;
    const active = context.active();
    const scoped = allowsProtectedTrace(tenantId)
      ? active
      : suppressTracing(trace.deleteSpan(active));
    return withProtectedTelemetryScope(existing ?? { tenantId }, () =>
      context.with(scoped, () =>
        loadConfig(req, res, (error?: unknown) => {
          if (error != null) return proceed(error);
          if (req.config == null)
            return proceed(new Error('Effective app configuration unavailable'));
          if (existing != null || hasChatProtection(req.config)) {
            return proceed();
          }
          return withProtectedTelemetryScope(undefined, () =>
            isChatTelemetryCandidate(req.method, req.originalUrl)
              ? runWithRequestSpan(req, res, unsuppressTracing(active), proceed)
              : context.with(active, proceed),
          );
        }),
      ),
    );
  };
}
