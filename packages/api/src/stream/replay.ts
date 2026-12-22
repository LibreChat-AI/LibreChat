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
import { getAzureReplacer } from '~/cdn/response';
import { SSE_KEEPALIVE_FRAME } from './keepalive';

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
  options?: { eventName?: string; final?: boolean },
) => boolean;

export function createReplayWriter(
  req: ServerRequest,
  res: Response & { flush?: () => void },
  job: GenerationJob,
  telemetry: SseStreamTelemetry,
  protocol: number,
): Write {
  const authorize = createAssistantReplayGuard(req, job);
  return (raw, options = {}) => {
    if (res.writableEnded) return false;
    const event = projectAssistantReplayEvent(req, job, raw);
    if (event == null) return true;
    if (!authorize(event)) {
      res.end();
      return false;
    }
    if (protocol < 2 && 'event' in event && event.event === 'on_steer_updated') return true;
    const payload = `event: ${options.eventName ?? 'message'}\ndata: ${JSON.stringify(omitProviderItemsFromEvent(event), getAzureReplacer())}\n\n`;
    res.write(payload);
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
  if (includeCreated && createdEvent && !write(createdEvent)) {
    subscription.unsubscribe();
    return subscription;
  }
  const written = resumeState
    ? write({ sync: true, resumeState, pendingEvents })
    : pendingEvents.every((event) => write(event));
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
}

export async function attachReplayStream(params: {
  jobs: ReplayStreamJobs;
  streamId: string;
  isResume: boolean;
  res: Pick<Response, 'writableEnded'>;
  signal: AbortSignal;
  expectedCreatedAt: number;
  writeEvent: Write;
  onDone: DoneHandler;
  onError: ErrorHandler;
}): Promise<StreamSubscription | null> {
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
