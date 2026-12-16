import { metrics } from '@opentelemetry/api';
import type { ObservableResult } from '@opentelemetry/api';

const bytes = {
  unit: 'By',
  advice: { explicitBucketBoundaries: [0, 1024, 16384, 65536, 262144, 1048576, 4194304, 12582912] },
};

type Stage =
  | 'workspace_response'
  | 'run_step_snapshot'
  | 'child_transcript_result'
  | 'child_transcript_row';

function observeMemory(result: ObservableResult): void {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  result.observe(rss, { kind: 'rss' });
  result.observe(heapUsed, { kind: 'heap_used' });
  result.observe(heapTotal, { kind: 'heap_total' });
  result.observe(external, { kind: 'external' });
  result.observe(arrayBuffers, { kind: 'array_buffers' });
}

function instruments() {
  const meter = metrics.getMeter('librechat.memory');
  return {
    payload: meter.createHistogram('librechat.payload.size', bytes),
    latency: meter.createHistogram('librechat.payload.duration', { unit: 'ms' }),
    backlog: meter.createHistogram('librechat.child.backlog.text', bytes),
    frames: meter.createHistogram('librechat.child.backlog.frames', { unit: '{frame}' }),
    memory: meter.createObservableGauge('librechat.process.memory', bytes),
  };
}

let active: ReturnType<typeof instruments> | undefined;

/** OTel meters acquired before startup are no-ops, not deferred proxies. */
export function startMemoryTelemetry(): void {
  if (active != null) return;
  active = instruments();
  active.memory.addCallback(observeMemory);
}

export function stopMemoryTelemetry(): void {
  active?.memory.removeCallback(observeMemory);
  active = undefined;
}

export function isMemoryTelemetryActive(): boolean {
  return active != null;
}

export function recordPayload(stage: Stage, size: number, elapsed: number): void {
  if (active == null) return;
  const attributes = { stage };
  active.payload.record(size, attributes);
  active.latency.record(elapsed, attributes);
}

/** Estimated queued UTF-8 text, not the queue's heap size. Structured fields are not counted. */
export function recordChildBacklog(
  size: number,
  count: number,
  phase: 'growth' | 'settlement',
): void {
  if (active == null) return;
  const attributes = { phase };
  active.backlog.record(size, attributes);
  active.frames.record(count, attributes);
}
