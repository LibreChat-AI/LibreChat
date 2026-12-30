import {
  chatResume,
  StepEvents,
  EModelEndpoint,
  fixedScheduleStream,
  fixedScheduleRunStream,
} from 'librechat-data-provider';
import {
  sendWhenReady,
  normalizeFrame,
  createSSETransport,
  isServerNotReadyError,
  generationProtocolHeaders,
} from '@librechat/chat';
import type { Agents, ChatEvent, TFixedSchedulePause } from 'librechat-data-provider';
import { postGenerationRequest } from '../../../data-provider/SSE/protocol';

type Resolution = Agents.ToolApprovalResolution[] | string | Record<string, string>;
export type FixedStreamState = 'complete' | 'reconcile' | 'interrupted';

export class FixedPauseError extends Error {
  constructor(status?: number, code?: string) {
    super('Fixed pause request failed');
    this.response = { status, ...(code && { data: { code } }) };
  }

  readonly response: { status?: number; data?: { code: string } };
}

export function fixedPauseStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('response' in error)) return;
  const { response } = error;
  if (
    response &&
    typeof response === 'object' &&
    'status' in response &&
    typeof response.status === 'number'
  )
    return response.status;
}

function text(parts: unknown): string {
  const items: unknown[] = Array.isArray(parts) ? parts : [parts];
  return items
    .map((part) => {
      if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'text') return '';
      return 'text' in part && typeof part.text === 'string' ? part.text : '';
    })
    .join('');
}

/** Attach before claiming the pause: a reference cannot attach once the continuation starts. */
export async function followFixedPause({
  pause,
  resolution,
  token,
  controller,
  onText,
  onEnd,
}: {
  pause: TFixedSchedulePause;
  resolution: Resolution;
  token: string;
  controller: AbortController;
  onText: (text: string) => void;
  onEnd: (state: FixedStreamState) => void;
}) {
  const { signal } = controller;
  const transport = createSSETransport({ token });
  let connected = false;
  let ended = false;
  let output = '';
  const stop = (state: FixedStreamState) => {
    if (ended || signal.aborted) return;
    ended = true;
    onEnd(state);
  };
  const append = (event: ChatEvent) => {
    if (event.type !== 'step' || event.data.event !== StepEvents.ON_MESSAGE_DELTA) return;
    const delta = text(event.data.data.delta.content);
    if (delta) {
      output += delta;
      onText(output);
    }
  };
  const attached = new Promise<void>((resolve, reject) => {
    const abort = () => reject(new FixedPauseError());
    signal.addEventListener('abort', abort, { once: true });
    transport.reconnectToStream(
      {
        url: fixedScheduleStream(pause.conversationId),
        headers: {
          ...generationProtocolHeaders(),
          'x-librechat-fixed-stream-token': pause.streamRef,
        },
      },
      {
        signal,
        onEvent: (event) => {
          if (signal.aborted || ended) return;
          if (!connected) {
            if (event.type === 'error') {
              reject(new FixedPauseError(event.status));
            } else if (event.type === 'sync') {
              if (event.data.resumeState?.conversationId !== pause.conversationId) {
                reject(new FixedPauseError());
                return;
              }
              connected = true;
              signal.removeEventListener('abort', abort);
              output = text(event.data.resumeState.aggregatedContent);
              onText(output);
              for (const frame of event.data.pendingEvents ?? []) {
                const replay = normalizeFrame(frame);
                if (replay) append(replay);
              }
              resolve();
            }
            return;
          }
          if (event.type === 'final') {
            const { responseMessage, reconcile, aborted } = event.data;
            if (responseMessage)
              onText(text(responseMessage.content) || responseMessage.text || '');
            const outcome = aborted || responseMessage?.unfinished ? 'interrupted' : 'complete';
            stop(reconcile ? 'reconcile' : outcome);
          } else if (event.type === 'error') {
            stop('interrupted');
            controller.abort();
          } else {
            append(event);
          }
        },
      },
    );
  });
  // Limit the attach handshake, not the resumed generation. Never POST after a failed attach.
  const timeout = setTimeout(() => {
    if (!connected) controller.abort();
  }, 15_000);
  let submitting = false;
  try {
    await attached;
    if (signal.aborted || ended) throw new FixedPauseError();
    submitting = true;
    const answer =
      typeof resolution === 'string' ? { answer: resolution } : { answers: resolution };
    const send = () =>
      postGenerationRequest<void>(
        chatResume(),
        {
          conversationId: pause.conversationId,
          actionId: pause.actionId,
          generationCreatedAt: pause.generationCreatedAt,
          agent_id: pause.agentId,
          endpoint: EModelEndpoint.agents,
          ...(Array.isArray(resolution) ? { decisions: resolution } : answer),
        },
        {
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'x-librechat-fixed-approval-token': pause.approvalRef,
          },
        },
      );
    await sendWhenReady(send, signal);
  } catch (error) {
    const status = fixedPauseStatus(error);
    /** The decision was not used, so the pause stays open to another try. */
    const waiting = isServerNotReadyError(error);
    if (submitting && !waiting && (status == null || status >= 500)) stop('interrupted');
    controller.abort();
    // React Query logs rejected requests. Do not retain a response body or request options.
    throw new FixedPauseError(status, waiting ? 'SERVER_NOT_READY' : undefined);
  } finally {
    clearTimeout(timeout);
  }
}

/** Read-only attachment to an occurrence. A fresh sync replaces previously displayed text. */
export function followFixedRun({
  run,
  conversationId,
  token,
  controller,
  onText,
  onEnd,
}: {
  run: string;
  conversationId: string;
  token: string;
  controller: AbortController;
  onText: (text: string) => void;
  onEnd: (state: FixedStreamState) => void;
}): void {
  const { signal } = controller;
  let output = '';
  let synced = false;
  const end = (state: FixedStreamState) => {
    if (signal.aborted) return;
    controller.abort();
    onEnd(state);
  };
  const append = (event: ChatEvent) => {
    if (event.type === 'step' && event.data.event === StepEvents.ON_MESSAGE_DELTA)
      output += text(event.data.data.delta.content);
  };
  const timeout = setTimeout(() => end('interrupted'), 15_000);
  signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
  createSSETransport({ token }).reconnectToStream(
    { url: fixedScheduleRunStream(run), headers: generationProtocolHeaders() },
    {
      signal,
      onEvent: (event) => {
        if (signal.aborted) return;
        if (event.type === 'sync') {
          const state = event.data.resumeState;
          if (state?.conversationId !== conversationId) return end('reconcile');
          clearTimeout(timeout);
          synced = true;
          output = text(state.aggregatedContent);
          for (const frame of event.data.pendingEvents ?? []) {
            const replay = normalizeFrame(frame);
            if (replay) append(replay);
          }
          onText(output);
        } else if (event.type === 'final' && synced) {
          const { responseMessage, reconcile, aborted } = event.data;
          if (responseMessage) onText(text(responseMessage.content) || responseMessage.text || '');
          if (reconcile) return end('reconcile');
          end(aborted || responseMessage?.unfinished ? 'interrupted' : 'complete');
        } else if (event.type === 'error') {
          end(event.status === 404 ? 'reconcile' : 'interrupted');
        } else if (synced) {
          const previous = output;
          append(event);
          if (output !== previous) onText(output);
        }
      },
    },
  );
}
