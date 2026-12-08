import { normalizeFrame, createSSETransport, generationProtocolHeaders } from '@librechat/chat';
import {
  chatResume,
  StepEvents,
  EModelEndpoint,
  fixedScheduleStream,
} from 'librechat-data-provider';
import type { Agents, ChatEvent, TFixedSchedulePause } from 'librechat-data-provider';
import { postGenerationRequest } from '../../../data-provider/SSE/protocol';

type Resolution = Agents.ToolApprovalResolution[] | string | Record<string, string>;
export type FixedStreamState = 'complete' | 'reconcile' | 'interrupted';

export class FixedPauseError extends Error {
  constructor(status?: number) {
    super('Fixed pause request failed');
    this.response = { status };
  }

  readonly response: { status?: number };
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
    await postGenerationRequest<void>(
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
  } catch (error) {
    const status = fixedPauseStatus(error);
    if (submitting && (status == null || status >= 500)) stop('interrupted');
    controller.abort();
    // React Query logs rejected requests. Do not retain a response body or request options.
    throw new FixedPauseError(status);
  } finally {
    clearTimeout(timeout);
  }
}
