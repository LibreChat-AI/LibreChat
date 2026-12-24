import { performance } from 'node:perf_hooks';
import { ApprovalEvents, StepEvents } from 'librechat-data-provider';
import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { AppConfig } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type { AgentStartupMilestone, AgentStartupResult } from './phases';
import type { ServerSentEvent } from '~/types';
import {
  isMetricsConfigured,
  recordAgentStartupMilestone,
  recordAgentStartupResult,
} from '~/app/metrics';
import { allowsProtectedTrace, protectsChatTelemetry } from '~/protection/telemetry';
import { agentStartupMilestones, agentStartupResults } from './phases';
import { getSafeSpanException } from '~/telemetry/safeException';

const SPAN_NAME = 'librechat.agent.startup';
const MILESTONES = new Set<string>(agentStartupMilestones);
const RESULTS = new Set<string>(agentStartupResults);
const RESPONSE_EVENTS = new Set<string>([
  ...Object.values(StepEvents),
  ApprovalEvents.ON_PENDING_ACTION,
  'attachment',
]);

interface AgentGenerationEventData {
  delta?: {
    content?:
      | {
          text?: string;
          think?: string;
        }
      | Array<{
          text?: string;
          think?: string;
        }>;
  };
}

export interface AgentStartupTelemetry {
  mark: (milestone: AgentStartupMilestone) => void;
  setStreamId: (streamId: string) => void;
  recordGenerationEvent: (event: ServerSentEvent) => boolean;
  end: (result: AgentStartupResult, error?: Error) => void;
}

interface AgentStartupTelemetryOptions {
  now?: () => number;
  startedAt?: number;
  spanStartedAt?: number;
  traceAllowed?: boolean;
}

interface AgentStartupState {
  accepted: boolean;
  telemetry: AgentStartupTelemetry;
}

type StartupRequest = { method: string; path: string; config?: AppConfig };

const requestTelemetry = new WeakMap<object, AgentStartupState>();
const ingress = new WeakMap<object, AgentStartupIngressTime>();
const EXCLUDED_AGENT_CHAT_PATHS = new Set(['/abort', '/resume', '/steer', '/steer/cancel']);

interface AgentStartupIngressTime {
  monotonic: number;
  epoch: number;
  observing: boolean;
  ended: boolean;
}

function isInitialAgentChatRequest(req: StartupRequest): boolean {
  return req.method === 'POST' && !EXCLUDED_AGENT_CHAT_PATHS.has(req.path);
}

function isRenderableDelta(event: ServerSentEvent): boolean {
  if (
    !('event' in event) ||
    (event.event !== StepEvents.ON_MESSAGE_DELTA &&
      event.event !== StepEvents.ON_REASONING_DELTA) ||
    typeof event.data === 'string'
  ) {
    return false;
  }

  const content = (event.data as AgentGenerationEventData).delta?.content;
  const parts = Array.isArray(content) ? content : [content];
  return parts.some(
    (part) =>
      (typeof part?.text === 'string' && part.text.length > 0) ||
      (typeof part?.think === 'string' && part.think.length > 0),
  );
}

function isResponseEvent(event: ServerSentEvent, renderableDelta: boolean): boolean {
  if ('final' in event) {
    return true;
  }
  if (!('event' in event)) {
    return false;
  }
  if (
    event.event === StepEvents.ON_MESSAGE_DELTA ||
    event.event === StepEvents.ON_REASONING_DELTA
  ) {
    return renderableDelta;
  }
  return RESPONSE_EVENTS.has(event.event);
}

export function createAgentStartupTelemetry(
  options: AgentStartupTelemetryOptions = {},
): AgentStartupTelemetry | undefined {
  const now = options.now ?? (() => performance.now());
  const startedAt = options.startedAt ?? now();
  const spanOptions = {
    kind: SpanKind.INTERNAL,
    ...(options.spanStartedAt != null && { startTime: options.spanStartedAt }),
  };
  const span =
    options.traceAllowed === false
      ? undefined
      : trace.getTracer('librechat.telemetry').startSpan(SPAN_NAME, spanOptions, context.active());
  const recording = span?.isRecording() ? span : undefined;
  const metricsEnabled = isMetricsConfigured();
  if (!recording) {
    span?.end();
  }
  if (!recording && !metricsEnabled) {
    return undefined;
  }
  const milestones = new Set<AgentStartupMilestone>();
  let ended = false;

  const elapsedMilliseconds = (): number => Math.max(0, now() - startedAt);

  const mark = (milestone: AgentStartupMilestone): void => {
    if (ended || !MILESTONES.has(milestone) || milestones.has(milestone)) {
      return;
    }

    milestones.add(milestone);
    const elapsedMs = elapsedMilliseconds();
    if (recording) {
      recording.addEvent(milestone, {
        'librechat.agent.startup.elapsed_ms': elapsedMs,
      });
    }
    if (metricsEnabled) {
      recordAgentStartupMilestone(milestone, elapsedMs / 1_000);
    }
  };

  const setStreamId = (streamId: string): void => {
    if (ended || !streamId) {
      return;
    }
    if (recording) {
      recording.setAttribute('librechat.stream.id', streamId);
    }
  };

  const end = (result: AgentStartupResult, error?: Error): void => {
    if (ended) {
      return;
    }

    ended = true;
    const normalizedResult: AgentStartupResult = RESULTS.has(result) ? result : 'error';
    if (recording) {
      recording.setAttributes({
        'librechat.agent.startup.duration_ms': elapsedMilliseconds(),
        'librechat.agent.startup.milestones.count': milestones.size,
        'librechat.agent.startup.result': normalizedResult,
      });
    }
    if (metricsEnabled) {
      recordAgentStartupResult(normalizedResult);
    }

    if (recording && error) {
      recording.recordException(getSafeSpanException(error));
    }
    if (recording && (normalizedResult === 'aborted' || normalizedResult === 'error')) {
      recording.setStatus({ code: SpanStatusCode.ERROR });
    }

    if (recording) {
      recording.end();
    }
  };

  const recordGenerationEvent = (event: ServerSentEvent): boolean => {
    if (ended) {
      return true;
    }

    const renderableDelta = isRenderableDelta(event);
    if (!isResponseEvent(event, renderableDelta)) {
      return false;
    }

    mark('first_response_event_queued');
    if (!renderableDelta) {
      return false;
    }

    mark('first_content_delta_queued');
    end('content_queued');
    return true;
  };

  return { mark, setStreamId, recordGenerationEvent, end };
}

export function getAgentStartupTelemetry(req: object): AgentStartupTelemetry | undefined {
  return requestTelemetry.get(req)?.telemetry;
}

export function acceptAgentStartupTelemetry(req: object, streamId: string): void {
  const state = requestTelemetry.get(req);
  if (state) {
    state.accepted = true;
    state.telemetry.setStreamId(streamId);
  }
}

/** Record early outcomes without opening a span before tenant policy resolves. */
function observeStartup(req: StartupRequest, res: Response, timing: AgentStartupIngressTime): void {
  timing.observing = true;
  const end = (result: AgentStartupResult): void => {
    if (timing.ended) return;
    timing.ended = true;
    const state = requestTelemetry.get(req);
    if (state?.accepted) {
      if (result !== 'aborted') state.telemetry.mark('ack_sent');
    } else if (state) {
      state.telemetry.end(result);
    } else if (isMetricsConfigured()) {
      recordAgentStartupResult(result);
    }
  };
  res.once('finish', () => end(res.statusCode >= 500 ? 'error' : 'rejected'));
  res.once('close', () => end('aborted'));
}

export function agentStartupIngressMiddleware(
  req: StartupRequest,
  res: Response,
  next: NextFunction,
): void {
  if (isInitialAgentChatRequest(req)) {
    const timing = {
      monotonic: performance.now(),
      epoch: Date.now(),
      observing: false,
      ended: false,
    };
    ingress.set(req, timing);
    if (isMetricsConfigured()) observeStartup(req, res, timing);
  }
  next();
}

/** When this process took the request, in milliseconds since 1970. */
export function readAgentStartupArrival(req: object): number | undefined {
  return ingress.get(req)?.epoch;
}

/** Counts the start of a handed-over run from its arrival at the process that took it. */
export function restoreAgentStartupArrival(req: object, epoch: number): void {
  const waited = Math.max(0, Date.now() - epoch);
  ingress.set(req, {
    monotonic: performance.now() - waited,
    epoch,
    observing: false,
    ended: false,
  });
}

/** Leaves the start of a run to the process that executes it, which records how it went. */
export function releaseAgentStartup(req: object): void {
  const timing = ingress.get(req);
  if (timing) timing.ended = true;
  requestTelemetry.delete(req);
}

export function agentStartupTelemetryMiddleware(
  req: StartupRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!isInitialAgentChatRequest(req)) {
    next();
    return;
  }

  const timing = ingress.get(req);
  if (timing?.ended || res.writableEnded || res.destroyed) {
    next();
    return;
  }
  const telemetry = createAgentStartupTelemetry({
    traceAllowed:
      req.config != null && (!protectsChatTelemetry(req.config) || allowsProtectedTrace()),
    startedAt: timing?.monotonic,
    spanStartedAt: timing?.epoch,
  });
  if (!telemetry) {
    next();
    return;
  }
  const state: AgentStartupState = { accepted: false, telemetry };
  requestTelemetry.set(req, state);

  if (!timing?.observing) {
    observeStartup(req, res, timing ?? { monotonic: 0, epoch: 0, observing: false, ended: false });
  }

  next();
}
