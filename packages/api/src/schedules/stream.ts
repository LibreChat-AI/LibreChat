import type { Request, RequestHandler, Response } from 'express';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ResumeSubscription, ResumeState } from '~/types/stream';
import type { FixedPauseTarget, FixedStopTarget } from './reference';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { ServerSentEvent } from '~/types/events';
import type { ServerRequest } from '~/types/http';
import { TERMINAL_PUBLICATION_RECONNECT_ERROR } from '~/stream/GenerationJobManager';
import { closeReconnectableStream, createStreamBacklog } from '~/stream/replay';
import { FIXED_STOP_HEADER, isPrivateScheduleStream } from './private';
import { bindProtectedTelemetry } from '~/protection/telemetry';
import { createSseStreamTelemetry } from '~/telemetry/stream';
import { createFixedPauseReferences } from './reference';
import { startSseKeepalive } from '~/stream/keepalive';
import { loadFixedStopTarget } from './occurrence';
import { FIXED_APPROVAL_HEADER } from './resume';
import { getReplacer } from '~/cdn/response';

export const FIXED_STREAM_HEADER = 'x-librechat-fixed-stream-token' as const;

function notFound(res: Response): void {
  res.status(404).json({ code: 'FIXED_STREAM_NOT_FOUND' });
}

/** A private reference on the ordinary endpoint is a routing error, not a foreground attach. */
export const rejectFixedStreamReference: RequestHandler = (req, res, next) => {
  if (
    req.headers[FIXED_STREAM_HEADER] != null ||
    req.headers[FIXED_APPROVAL_HEADER] != null ||
    req.headers[FIXED_STOP_HEADER] != null
  )
    return notFound(res);
  next();
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function textPart(value: unknown): { type: 'text'; text: string } | undefined {
  const part = record(value);
  if (part?.type === 'text' && typeof part.text === 'string') {
    return { type: 'text', text: part.text };
  }
}

function textParts(parts: readonly unknown[] | undefined): { type: 'text'; text: string }[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) => textPart(part) ?? []);
}

/** Only the user-visible assistant text crosses this boundary. Provider traces, tool data,
 * prompts, attachments and approval/stream identifiers do not belong in the chat stream. */
function projectDelta(event: ServerSentEvent): object | undefined {
  if (!('event' in event) || event.event !== 'on_message_delta') return;
  const input = record(record(event.data)?.delta)?.content;
  const content = Array.isArray(input) ? textParts(input) : textPart(input);
  if (content && (!Array.isArray(content) || content.length > 0)) {
    return { event: event.event, data: { delta: { content } } };
  }
}

function projectFinal(event: ServerSentEvent, conversationId: string): object {
  const final = 'final' in event ? event : undefined;
  const response = final?.responseMessage;
  return {
    final: true,
    conversation: { conversationId },
    ...(final?.reconcile === true && { reconcile: true }),
    ...(final?.aborted === true && { aborted: true }),
    ...(response && {
      responseMessage: {
        conversationId,
        content: textParts(response.content),
        ...(final?.aborted !== true &&
          typeof response.text === 'string' && { text: response.text }),
        ...(response.unfinished === true && { unfinished: true }),
        isCreatedByUser: false,
      },
    }),
  };
}

function projectSync(state: ResumeState | null, conversationId: string): object {
  return {
    conversationId,
    runSteps: [],
    aggregatedContent: textParts(state?.aggregatedContent),
  };
}

export function createFixedStreamHandler(deps: {
  getOwnerText: OwnerTextFactory;
  reattach?: {
    find: ScheduleMethods['findFixedScheduleOccurrence'];
    canAccess: (target: FixedStopTarget) => Promise<boolean>;
  };
  canAccess: (target: FixedPauseTarget) => Promise<boolean>;
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  jobs: Pick<GenerationJobManagerClass, 'getJobStore' | 'subscribeWithResume' | 'markSyncSent'>;
  loadKeepalive: (req: ServerRequest) => number | Promise<number>;
  getProtocol: (req: Request, job: { metadata: { generationProtocolVersion?: 1 | 2 } }) => number;
}): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const request = req as ServerRequest;
    const reference = req.headers[FIXED_STREAM_HEADER];
    const { runId } = req.params;
    const user = request.user;
    const reattach = deps.reattach;
    const text = reattach || !user?.id ? undefined : deps.getOwnerText(user.id);
    const schedules = request.config?.interfaceConfig?.schedules;
    if (
      !user?.id ||
      (reattach
        ? typeof runId !== 'string' ||
          typeof schedules !== 'object' ||
          schedules?.use === false ||
          schedules?.fixed !== true ||
          schedules?.fixedDispatch !== true
        : typeof reference !== 'string' || !text)
    )
      return notFound(res);

    const abort = new AbortController();
    let subscription: ResumeSubscription | null = null;
    let active = false;
    res.once(
      'close',
      bindProtectedTelemetry(() => {
        abort.abort();
        subscription?.unsubscribe();
      }),
    );
    try {
      const store = deps.jobs.getJobStore();
      const owner = { userId: user.id, tenantId: user.tenantId };
      const resolve = async () => {
        if (reattach && typeof runId === 'string') {
          const ref = await reattach.find(runId, owner, 'stop');
          if (!ref) return null;
          const target = await loadFixedStopTarget(ref, deps.registry, store);
          if (!target || target.identity.actionId || !(await reattach.canAccess(target)))
            return null;
          return {
            ...target.identity,
            provider: target.identity.providerExecutionId,
            protocol: target.generationProtocolVersion,
          };
        }
        const { conversationId } = req.params;
        if (
          !text ||
          typeof conversationId !== 'string' ||
          !conversationId ||
          isPrivateScheduleStream(conversationId)
        )
          return null;
        const refs = createFixedPauseReferences({ text, registry: deps.registry, store });
        const resolved = await refs.resolve('stream', { ...owner, conversationId }, reference);
        if (!resolved || !(await deps.canAccess(resolved.target))) return null;
        return {
          ...resolved.target.pause,
          provider: resolved.target.pause.providerExecutionId,
          protocol: resolved.target.generationProtocolVersion,
        };
      };
      const target = await resolve();
      if (abort.signal.aborted) return;
      if (!target) return notFound(res);
      const { streamId, conversationId, createdAt, actionId } = target;
      const protocol = deps.getProtocol(req, {
        metadata: { generationProtocolVersion: target.protocol },
      });
      const sse = createSseStreamTelemetry({
        req: request,
        res,
        streamId: conversationId,
        isResume: true,
        route: reattach
          ? '/api/schedules/runs/:runId/stream'
          : '/api/agents/chat/fixed/stream/:conversationId',
      });
      const backlog = createStreamBacklog(res);
      const write = (event: object, name = 'message', final = false, replay = false) => {
        if (!active || res.writableEnded || abort.signal.aborted) return;
        if (backlog.closeIfFull()) return;
        const frame = `event: ${name}\ndata: ${JSON.stringify(event, getReplacer(res))}\n\n`;
        res.write(frame);
        if (!replay) backlog.add(frame);
        sse.recordWrite(frame, { final });
        if ('flush' in res && typeof res.flush === 'function') res.flush();
      };
      const sendError = (error: string) => {
        if (!active || res.writableEnded || abort.signal.aborted) return;
        sse.recordErrorEventEmitted();
        if (error === TERMINAL_PUBLICATION_RECONNECT_ERROR) {
          closeReconnectableStream(res);
          return;
        }
        write(
          { error: 'Fixed schedule stream ended', generationProtocolVersion: protocol },
          'error',
        );
        res.end();
      };
      const attached = await deps.jobs.subscribeWithResume(
        streamId,
        (event) => {
          if ('event' in event && event.event === 'on_pending_action') {
            const next = record(event.data)?.actionId;
            if (
              typeof next === 'string' &&
              next !== actionId &&
              active &&
              !res.writableEnded &&
              !abort.signal.aborted
            ) {
              // A new pause needs its own reference. Do not forward the approval event.
              sse.recordFinalEventEmitted();
              write(
                { final: true, reconcile: true, generationProtocolVersion: protocol },
                'message',
                true,
              );
              res.end();
            }
            return;
          }
          const delta = projectDelta(event);
          if (delta) write(delta);
        },
        (event) => {
          if (!active || res.writableEnded || abort.signal.aborted) return;
          sse.recordFinalEventEmitted();
          write(
            { ...projectFinal(event, conversationId), generationProtocolVersion: protocol },
            'message',
            true,
          );
          res.end();
        },
        sendError,
        { expectedCreatedAt: createdAt, signal: abort.signal },
      );
      subscription = attached.subscription;
      if (abort.signal.aborted) return;
      // Normal replay waits for activation. Revalidate the occurrence and pause after
      // that asynchronous work, before emitting even the initial snapshot.
      const current = subscription && (await resolve());
      if (abort.signal.aborted) return;
      if (
        !current ||
        current.streamId !== streamId ||
        current.createdAt !== createdAt ||
        current.provider !== target.provider ||
        current.actionId !== actionId
      ) {
        sse.recordSubscribeFailed();
        return notFound(res);
      }
      res.set({
        'Content-Encoding': 'identity',
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'x-librechat-generation-protocol': String(protocol),
      });
      active = true;
      res.flushHeaders();
      sse.recordHeadersFlushed();
      startSseKeepalive(res, deps.loadKeepalive(request));
      write(
        {
          sync: true,
          resumeState: projectSync(attached.resumeState, conversationId),
          pendingEvents: attached.pendingEvents.flatMap((event) => projectDelta(event) ?? []),
        },
        'message',
        false,
        true,
      );
      deps.jobs.markSyncSent(streamId, createdAt);
      subscription?.activate();
    } catch {
      if (abort.signal.aborted || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
      } else {
        res.status(503).json({ code: 'FIXED_STREAM_UNAVAILABLE' });
      }
    } finally {
      if (!active || abort.signal.aborted || res.writableEnded || res.destroyed) {
        subscription?.unsubscribe();
      }
    }
  };
}
