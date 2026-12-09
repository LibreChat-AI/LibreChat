import { context, trace } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { decideDestinationWrite } from 'librechat-data-provider';
import { getProtectedTelemetryScope, withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';

function hasChatProtection(app?: AppConfig): boolean {
  return (
    app?.config?.outputProtection !== undefined ||
    app?.messageFilter?.pii != null ||
    app?.filters?.messages?.pii != null ||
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
          return withProtectedTelemetryScope(undefined, () => context.with(active, next));
        }),
      ),
    );
  };
}
