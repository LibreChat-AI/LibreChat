import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import { sanitizeSpanAttributes, sanitizeUrlReferences, withholdNetworkBody } from './privacy';

function sanitizeSpan(span: ReadableSpan, withholdMessageBodies: boolean): ReadableSpan {
  const redactBody = withholdNetworkBody(span.attributes, withholdMessageBodies);
  return {
    name: sanitizeUrlReferences(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: {
      ...span.status,
      ...(span.status.message ? { message: sanitizeUrlReferences(span.status.message) } : {}),
    },
    attributes: sanitizeSpanAttributes(span.attributes, redactBody, withholdMessageBodies),
    resource: resourceFromAttributes(
      sanitizeSpanAttributes(span.resource.attributes, redactBody, withholdMessageBodies),
    ),
    instrumentationScope: span.instrumentationScope,
    events: span.events.map((event) => ({
      ...event,
      name: sanitizeUrlReferences(event.name),
      ...(event.attributes
        ? {
            attributes: sanitizeSpanAttributes(event.attributes, redactBody, withholdMessageBodies),
          }
        : {}),
    })),
    links: span.links.map((link) => ({
      ...link,
      ...(link.attributes
        ? {
            attributes: sanitizeSpanAttributes(link.attributes, redactBody, withholdMessageBodies),
          }
        : {}),
    })),
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/** Redact at the real exporter boundary; the pinned SDK's attribute callback is not wired by its default exporter. */
export class PrivacyTraceExporter implements SpanExporter {
  constructor(
    private readonly exporter: SpanExporter,
    private readonly shouldWithholdMessageBodies: (span: ReadableSpan) => boolean = () => false,
  ) {}

  export(spans: ReadableSpan[], callback: Parameters<SpanExporter['export']>[1]): void {
    this.exporter.export(
      spans.map((span) => sanitizeSpan(span, this.shouldWithholdMessageBodies(span))),
      callback,
    );
  }

  shutdown(): Promise<void> {
    return this.exporter.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.exporter.forceFlush?.() ?? Promise.resolve();
  }
}
