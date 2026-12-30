import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type {
  DoneHandler,
  ErrorHandler,
  GenerationJob,
  StreamSubscription,
  SubscribeOptions,
  SubscribeWithResumeResult,
} from '~/types/stream';
import type { AssistantConfig, AssistantReplayFrame } from '~/protection/assistant';
import type { SseStreamTelemetry } from '~/telemetry/stream';
import type { ServerRequest } from '~/types';
import {
  createAssistantReplayGuard,
  projectAssistantReplayEvent,
  protectsAssistantReplay,
} from '~/protection/assistant';
import { toClientPendingAction } from '~/agents/hitl/policy';
import { omitProviderItemsFromEvent } from '~/utils/message';
import { SSE_KEEPALIVE_FRAME } from './keepalive';
import { getReplacer } from '~/cdn/response';

/** Assistant protection supports no tool approval payloads. */
export function projectAssistantPendingAction(
  config: AssistantConfig | undefined,
  job: GenerationJob,
): ReturnType<typeof toClientPendingAction> {
  if (protectsAssistantReplay(config, job)) return;
  return toClientPendingAction(job.metadata.pendingAction);
}

type Write = (
  event: AssistantReplayFrame,
  options?: { eventName?: string; final?: boolean; replay?: boolean },
) => boolean;

export function createReplayWriter(
  req: ServerRequest,
  res: Response & { flush?: () => void },
  job: GenerationJob,
  telemetry: SseStreamTelemetry,
  protocol: number,
): Write {
  const authorize = createAssistantReplayGuard(req, job);
  const backlog = createStreamBacklog(res);
  return (raw, options = {}) => {
    if (res.writableEnded) return false;
    const event = projectAssistantReplayEvent(req, job, raw);
    if (event == null) return true;
    if (!authorize(event)) {
      res.end();
      return false;
    }
    if (protocol < 2 && 'event' in event && event.event === 'on_steer_updated') return true;
    if (!options.replay && backlog.closeIfFull()) return false;
    const payload = `event: ${options.eventName ?? 'message'}\ndata: ${JSON.stringify(omitProviderItemsFromEvent(event), getReplacer(res))}\n\n`;
    res.write(payload);
    if (!options.replay) backlog.add(payload);
    telemetry.recordWrite(payload, { final: options.final });
    res.flush?.();
    return true;
  };
}

export interface ReconnectableStreamResponse {
  readonly writableEnded: boolean;
  readonly destroyed?: boolean;
  write(chunk: string): unknown;
  end(): unknown;
  flush?: () => void;
}

/**
 * Ends an SSE response cleanly without an application error or `final` frame so
 * the client reconnects and replays durable state. Destroying the socket after
 * flushing chunked headers leaves reverse proxies (Azure App Service, Application
 * Gateway, nginx) with an aborted upstream response they turn into HTTP 502.
 * Writing a comment frame before `res.end()` terminates the 200 chunked body
 * cleanly while `createSSETransport` treats EOF before `final` as reconnectable.
 */
export function closeReconnectableStream(res: ReconnectableStreamResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(SSE_KEEPALIVE_FRAME);
  res.flush?.();
  res.end();
}

/**
 * How much a client may leave unread before its stream is closed for a reconnect. A constant like
 * the early event buffer limit in `GenerationJobManager`: it protects the process's memory, and
 * reaching it only costs the client a reconnect, so no operator needs to tune it.
 */
const STREAM_BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
/**
 * How long a stream closed by that limit may go without the client reading anything. A constant
 * for the same reason: it only frees the unread data. An open stream has no such timer.
 */
const STREAM_DRAIN_TIMEOUT_MS = 30_000;

export interface StreamBacklog {
  /** Counts a written live frame. A snapshot is left out, so one of any size can drain. */
  add(frame: string): void;
  /** Closes the stream for a reconnect when the client is too far behind to write more. */
  closeIfFull(): boolean;
}

/**
 * Bounds what a response holds in memory for a client that reads slower than the run writes.
 * The client gets what is queued, reconnects and continues from a fresh snapshot. The timeout
 * restarts while bytes still leave, so only a client that stopped reading is cut off.
 */
export function createStreamBacklog(
  res: ReconnectableStreamResponse & Pick<Response, 'writableLength' | 'setTimeout' | 'destroy'>,
): StreamBacklog {
  let live = 0;
  return {
    add(frame) {
      live += Buffer.byteLength(frame);
    },
    closeIfFull() {
      /** Snapshots go out first, so the unread end of the queue is live frames. */
      const unread = Math.min(live, res.writableLength);
      if (!(unread > STREAM_BACKLOG_MAX_BYTES)) return false;
      closeReconnectableStream(res);
      res.setTimeout(STREAM_DRAIN_TIMEOUT_MS, () => res.destroy());
      return true;
    },
  };
}

export function activateReplay(
  { subscription, resumeState, pendingEvents, createdEvent }: SubscribeWithResumeResult,
  res: Pick<Response, 'writableEnded'>,
  signal: AbortSignal,
  write: Write,
  synced: () => void,
  streamId: string,
  includeCreated = false,
): SubscribeWithResumeResult['subscription'] {
  if (subscription == null) return null;
  if (signal.aborted || res.writableEnded) {
    subscription.unsubscribe();
    return subscription;
  }
  if (includeCreated && createdEvent && !write(createdEvent, { replay: true })) {
    subscription.unsubscribe();
    return subscription;
  }
  const written = resumeState
    ? write({ sync: true, resumeState, pendingEvents }, { replay: true })
    : pendingEvents.every((event) => write(event, { replay: true }));
  if (!written) {
    subscription.unsubscribe();
    return subscription;
  }
  if (resumeState) {
    synced();
    logger.debug(
      `[AgentStream] Sent sync event for ${streamId} with ${resumeState.runSteps.length} run steps, ${pendingEvents.length} pending events`,
    );
  } else if (pendingEvents.length > 0) {
    logger.warn(
      `[AgentStream] Resume state null for ${streamId}, replayed ${pendingEvents.length} gap events directly`,
    );
  }
  subscription.activate();
  return subscription;
}

export interface ReplayStreamJobs {
  subscribe(
    streamId: string,
    onChunk: Write,
    onDone?: DoneHandler,
    onError?: ErrorHandler,
    options?: SubscribeOptions,
  ): Promise<StreamSubscription | null>;
  subscribeWithResume(
    streamId: string,
    onChunk: Write,
    onDone?: DoneHandler,
    onError?: ErrorHandler,
    options?: Pick<SubscribeOptions, 'signal' | 'expectedCreatedAt'>,
  ): Promise<SubscribeWithResumeResult>;
  markSyncSent(streamId: string, expectedCreatedAt?: number): void;
  follow(streamId: string, createdAt: number): void;
}

export async function attachReplayStream(params: {
  jobs: ReplayStreamJobs;
  job: Pick<GenerationJob, 'metadata'>;
  streamId: string;
  isResume: boolean;
  res: Pick<Response, 'writableEnded'>;
  signal: AbortSignal;
  expectedCreatedAt: number;
  writeEvent: Write;
  onDone: DoneHandler;
  onError: ErrorHandler;
}): Promise<StreamSubscription | null> {
  const attached = await attach(params);
  const { jobs, job, streamId, signal, expectedCreatedAt } = params;
  /** Last, so that all that the run then writes reaches this page. */
  if (attached && !signal.aborted && job.metadata.writesChat)
    jobs.follow(streamId, expectedCreatedAt);
  return attached;
}

async function attach(
  params: Parameters<typeof attachReplayStream>[0],
): Promise<StreamSubscription | null> {
  const { jobs, streamId, isResume, res, signal, expectedCreatedAt, writeEvent, onDone, onError } =
    params;
  const markSynced = () => jobs.markSyncSent(streamId, expectedCreatedAt);
  if (isResume) {
    const replay = await jobs.subscribeWithResume(streamId, writeEvent, onDone, onError, {
      signal,
      expectedCreatedAt,
    });
    return activateReplay(replay, res, signal, writeEvent, markSynced, streamId);
  }
  return jobs.subscribe(streamId, writeEvent, onDone, onError, {
    signal,
    expectedCreatedAt,
    onInitialReplay: (replay) =>
      activateReplay(replay, res, signal, writeEvent, markSynced, streamId, true),
  });
}
