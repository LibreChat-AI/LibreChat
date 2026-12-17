import { suppressTracing } from '@opentelemetry/core';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { DetachedLogSource } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import { allowsProtectedTrace } from './telemetry';
import { isTriggered } from '~/agents/chat/origin';

/** A claimed delivery does not authorize a telemetry destination. Never inherit a wake-up request's span. */
export function runWithDetachedTelemetry<T>(run: () => T, source: DetachedLogSource): T {
  return withProtectedTelemetryScope({ operationalLogs: source }, () => {
    const scope = allowsProtectedTrace() ? ROOT_CONTEXT : suppressTracing(ROOT_CONTEXT);
    return context.with(scope, run);
  });
}

export function withDetachedTelemetry<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
  source: DetachedLogSource,
): (...args: Args) => Result {
  return (...args) => runWithDetachedTelemetry(() => run(...args), source);
}

/** The loopback request has no worker context. Only authentication may classify it as detached. */
export const protectDetachedDispatchTelemetry: RequestHandler = (
  req: Parameters<RequestHandler>[0] & { _isAgentTrigger?: boolean },
  _res,
  next,
) => (isTriggered(req) ? runWithDetachedTelemetry(next, 'dispatch') : next());
