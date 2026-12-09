import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { AssistantConfig, AssistantReplayFrame } from '~/protection/assistant';
import type { GenerationJob, SubscribeWithResumeResult } from '~/types/stream';
import type { SseStreamTelemetry } from '~/telemetry/stream';
import type { ServerRequest } from '~/types';
import {
  createAssistantReplayGuard,
  projectAssistantReplayEvent,
  protectsAssistantReplay,
} from '~/protection/assistant';
import { toClientPendingAction } from '~/agents/hitl/policy';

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
    const payload = `event: ${options.eventName ?? 'message'}\ndata: ${JSON.stringify(event)}\n\n`;
    res.write(payload);
    telemetry.recordWrite(payload, { final: options.final });
    res.flush?.();
    return true;
  };
}

export function activateReplay(
  { subscription, resumeState, pendingEvents }: SubscribeWithResumeResult,
  res: Pick<Response, 'writableEnded'>,
  signal: AbortSignal,
  write: Write,
  synced: () => void,
  streamId: string,
): SubscribeWithResumeResult['subscription'] {
  if (subscription == null) return null;
  if (signal.aborted || res.writableEnded) {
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
