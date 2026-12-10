import { suppressTracing } from '@opentelemetry/core';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import { allowsProtectedTrace } from './telemetry';

/** A claimed delivery does not authorize a telemetry destination. Never inherit a wake-up request's span. */
export function runWithDetachedTelemetry<T>(run: () => T): T {
  return withProtectedTelemetryScope({}, () => {
    const scope = allowsProtectedTrace() ? ROOT_CONTEXT : suppressTracing(ROOT_CONTEXT);
    return context.with(scope, run);
  });
}

export function withDetachedTelemetry<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => runWithDetachedTelemetry(() => run(...args));
}

/** The loopback request has no worker context. Only authentication may classify it as detached. */
export const protectDetachedDispatchTelemetry: RequestHandler = (
  req: Parameters<RequestHandler>[0] & { _isAgentTrigger?: boolean },
  _res,
  next,
) => (req._isAgentTrigger === true ? runWithDetachedTelemetry(next) : next());
