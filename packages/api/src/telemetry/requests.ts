import type { IncomingMessage } from 'node:http';
import type { Span } from '@opentelemetry/api';

const spans = new WeakMap<IncomingMessage, Span>();
const arrivals = new WeakMap<IncomingMessage, number>();

export function setTelemetryRequestSpan(request: IncomingMessage, span: Span): void {
  spans.set(request, span);
}

export function getTelemetryRequestSpan(request: IncomingMessage): Span | undefined {
  return spans.get(request);
}

/** Remember when a request arrived whose span has to wait for the tenant's policy. */
export function deferRequestSpan(request: IncomingMessage): void {
  arrivals.set(request, Date.now());
}

export function getDeferredArrival(request: IncomingMessage): number | undefined {
  return arrivals.get(request);
}
