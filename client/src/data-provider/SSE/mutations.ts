import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, EModelEndpoint } from 'librechat-data-provider';
import { sendWhenReady, getSteerErrorCode, routeSteerFailure } from '@librechat/chat';
import type {
  Agents,
  TMessage,
  ToolInputAnswer,
  TEphemeralAgent,
  CodeApprovalMode,
  TAgentQueuedTurnReceipt,
} from 'librechat-data-provider';
import type { AbortStreamParams, AbortStreamResponse } from '@librechat/chat/react';
import { useChatTransport } from '~/Providers/ChatTransportContext';
import { agentQueuedTurnsQueryKey } from './queuedTurns';
import { postGenerationRequest } from './protocol';

export type { AbortStreamParams, AbortStreamResponse } from '@librechat/chat/react';

/**
 * Abort an ongoing generation stream.
 * The backend will emit a `done` event with `aborted: true` to the SSE stream,
 * allowing the client to handle cleanup via the normal event flow.
 *
 * Can pass either streamId or conversationId - backend will find the job.
 */
export const abortStream = async (params: AbortStreamParams): Promise<AbortStreamResponse> => {
  console.log('[abortStream] Calling abort endpoint with params:', params);
  const result = await postGenerationRequest<AbortStreamResponse>(
    `${apiBaseUrl()}/api/agents/chat/abort`,
    params,
  );
  console.log('[abortStream] Abort response:', result);
  return result;
};

/**
 * React Query mutation hook for aborting a generation stream, through the host's transport.
 * Use this when the user explicitly clicks the stop button.
 */
export function useAbortStreamMutation() {
  const transport = useChatTransport();
  return useMutation({
    mutationFn: transport.abort,
  });
}

/**
 * Agent/endpoint selection fields the resume route needs so its shared
 * `buildEndpointOption` middleware can reconstruct the same agent that paused.
 * Mirrors the fields a normal `POST /api/agents/chat` message carries; sourced
 * from the active conversation (and the conversation's ephemeral-agent state).
 */
export interface ResumeAgentFields {
  conversationId: string;
  /** Exact paused generation being resumed. Optional: when the client has not
   *  observed the epoch, the server resolves against its authoritative job and
   *  still fences on `actionId`. */
  generationCreatedAt?: number;
  resumeCodeApprovalMode?: CodeApprovalMode;
  endpoint?: EModelEndpoint | string | null;
  endpointType?: EModelEndpoint | string | null;
  agent_id?: string | null;
  model?: string | null;
  spec?: string | null;
  /** Ephemeral agents derive instructions from this; re-sent so resume rebuilds the
   *  same graph (and matches the server's request fingerprint). */
  promptPrefix?: string | null;
  ephemeralAgent?: TEphemeralAgent | null;
  isTemporary?: boolean;
}

/** Successful resume ACK. The continuation streams over the existing SSE. */
export interface ResumeResponse {
  generationProtocolVersion?: number;
  streamId: string;
  conversationId: string;
  status: 'resuming';
}

/**
 * Shared base for both resume payloads: the agent selection fields, plus the
 * `endpoint` defaulted to `agents` (the resume route lives under the agents
 * router and `buildEndpointOption` keys off it).
 */
const buildResumeBase = (fields: ResumeAgentFields) => ({
  ...fields,
  endpoint: fields.endpoint ?? EModelEndpoint.agents,
});

/** A decision waits while nothing can run agents, the way a message does, and is used once. */
const postResume = (body: object): Promise<ResumeResponse> =>
  sendWhenReady(() =>
    postGenerationRequest<ResumeResponse>(`${apiBaseUrl()}/api/agents/chat/resume`, body),
  );

export interface SubmitToolApprovalParams extends ResumeAgentFields {
  /** Identifies the paused action; the server 409s a stale/mismatched id. */
  actionId: string;
  /** One entry per paused tool_call_id — the server 400s a partial batch. */
  decisions: Agents.ToolApprovalResolution[];
}

/**
 * Submit a batch of tool-approval decisions to resume a paused generation.
 * POSTs to the shared resume route; the continuation streams over the existing
 * SSE connection (this only fires the POST — it does not open a new stream).
 */
export const submitToolApproval = async (
  params: SubmitToolApprovalParams,
): Promise<ResumeResponse> => {
  const { actionId, decisions, ...fields } = params;
  return postResume({
    ...buildResumeBase(fields),
    actionId,
    decisions,
  });
};

/**
 * React Query mutation hook for submitting tool-approval decisions.
 * Mirrors {@link useAbortStreamMutation}; the resumed stream arrives on the SSE.
 */
export function useSubmitToolApprovalMutation() {
  return useMutation({
    mutationFn: submitToolApproval,
  });
}

export interface SubmitAskAnswerParams extends ResumeAgentFields {
  actionId: string;
  /** Free-form answer for a legacy single-question pause. */
  answer?: string;
  /** Answers keyed by question id for a batched pause. */
  answers?: Record<string, string>;
}

/**
 * Submit an ask-user-question answer to resume a paused generation.
 * POSTs to the shared resume route; the continuation streams over the existing SSE.
 */
export const submitAskAnswer = async (params: SubmitAskAnswerParams): Promise<ResumeResponse> => {
  const { actionId, answer, answers, ...fields } = params;
  return postResume({
    ...buildResumeBase(fields),
    actionId,
    ...(answer != null && { answer }),
    ...(answers != null && { answers }),
  });
};

/**
 * React Query mutation hook for submitting an ask-user answer.
 * Mirrors {@link useAbortStreamMutation}; the resumed stream arrives on the SSE.
 */
export function useSubmitAskAnswerMutation() {
  return useMutation({
    mutationFn: submitAskAnswer,
  });
}

export interface SubmitToolInputsParams extends ResumeAgentFields {
  actionId: string;
  /** One answer for each waiting tool call; the server refuses a partial batch. */
  inputs: Record<string, ToolInputAnswer>;
}

/** Answers what the tools of a paused generation asked. The continuation streams over the SSE. */
export const submitToolInputs = async (params: SubmitToolInputsParams): Promise<ResumeResponse> => {
  const { actionId, inputs, ...fields } = params;
  return postResume({
    ...buildResumeBase(fields),
    actionId,
    inputs,
  });
};

export function useSubmitToolInputsMutation() {
  return useMutation({
    mutationFn: submitToolInputs,
  });
}

export interface SteerMessageParams {
  /** Its writer sends it although a plugin could not check it. */
  sendUnchecked?: boolean;
  conversationId: string;
  /** Exact live generation being steered. */
  generationCreatedAt?: number;
  /** Correlates terminal events that can arrive before this POST's response. */
  clientSteerId?: string;
  text: string;
  /** Attachment refs steered with the message (already uploaded). */
  files?: TMessage['files'];
  /** Quoted excerpts steered with the message ("Add to chat" selections). The
   *  server normalizes them like a normal send's quotes and merges them into
   *  the model-bound turn at the injection boundary. */
  quotes?: string[];
  /**
   * Ask the server to seal the live model stream at the next provider-safe
   * boundary rather than waiting for a tool step. Never a rejection reason:
   * a server or SDK without the capability still queues the steer and echoes
   * `preempt: false`, which relabels the chip instead of erroring.
   */
  preempt?: boolean;
  /** Lets the server promote this steer to a durable queued turn if the run ends
   *  without applying it; the FINAL event then reports it in `promotedSteers`. */
  promoteLeftover?: boolean;
  /** Sent with `promoteLeftover`: the code approval mode a promoted turn starts under. */
  codeApprovalMode?: CodeApprovalMode;
  queuedTurnId?: string;
}

/** Successful steer ACK: the server queued the message for mid-run injection. */
export interface SteerMessageResponse {
  generationProtocolVersion?: number;
  status: 'queued';
  steerId: string;
  position: number;
  conversationId: string;
  /** Whether the seal request was actually armed; see {@link SteerMessageParams.preempt}. */
  preempt?: boolean;
  preemptRevision?: number;
  /** Echoed when the durable item carries the sent quotes. Absent on a
   *  pre-quotes server (which 202s while dropping them) — the client then
   *  re-stages the excerpts as composer chips instead of losing them. */
  quotesAccepted?: boolean;
  queuedTurnHandled?: boolean;
  /** Receipt replay after this item already left the durable queue. */
  settled?: boolean;
  /** Settled specifically by terminal drain; restore as a queued follow-up. */
  leftover?: boolean;
  replayed?: boolean;
}

/**
 * Queue a mid-run steering message against the conversation's active run.
 * The server injects it at the next tool-batch boundary — or, when `preempt`
 * is armed, at the next provider-safe token boundary — and streams an
 * `on_steer_applied` event over the existing SSE; this only fires the POST.
 * Rejections carry a `code` the caller degrades on (NO_ACTIVE_RUN → normal
 * send, RUN_PAUSED / STEER_UNSUPPORTED → client-side queue).
 */
export const steerMessage = async (params: SteerMessageParams): Promise<SteerMessageResponse> => {
  return postGenerationRequest<SteerMessageResponse>(
    `${apiBaseUrl()}/api/agents/chat/steer`,
    params,
  );
};

/** React Query mutation hook for steering, through the host's transport; the injection
 *  arrives on the SSE. */
export function useSteerMessageMutation() {
  const queryClient = useQueryClient();
  const transport = useChatTransport();
  return useMutation({
    mutationFn: transport.steer,
    onMutate: ({ conversationId, queuedTurnId }) => {
      if (queuedTurnId != null) {
        void queryClient.cancelQueries({ queryKey: agentQueuedTurnsQueryKey(conversationId) });
      }
    },
    onSettled: (result, error, { conversationId, queuedTurnId }) => {
      if (queuedTurnId == null) return;
      const queryKey = agentQueuedTurnsQueryKey(conversationId);
      const code = error != null ? getSteerErrorCode(error) : undefined;
      if (
        result?.queuedTurnHandled === true ||
        code === 'QUEUED_TURN_ALREADY_HANDLED' ||
        code === 'QUEUED_TURN_NOT_FOUND' ||
        (error != null && routeSteerFailure(error, 2) === 'uncertain')
      ) {
        queryClient.setQueryData<TAgentQueuedTurnReceipt[]>(queryKey, (prev) =>
          prev?.filter((item) => item.queuedTurnId !== queuedTurnId),
        );
      }
      void queryClient.invalidateQueries({ queryKey });
    },
  });
}

export interface CancelSteerParams {
  conversationId: string;
  steerId: string;
  clientSteerId?: string;
  /** Exact generation that owns this steer receipt. */
  generationCreatedAt?: number;
}

export interface CancelSteerResponse {
  generationProtocolVersion?: number;
  removed?: boolean;
}

/**
 * Cancels a still-queued steer before injection. `removed: false` means the
 * cancel lost its race (already injected, or the run ended) — not an error;
 * the client defers to the events it will receive.
 */
export const cancelSteerMessage = async (
  params: CancelSteerParams,
): Promise<CancelSteerResponse> => {
  return postGenerationRequest<CancelSteerResponse>(
    `${apiBaseUrl()}/api/agents/chat/steer/cancel`,
    params,
  );
};

export function useCancelSteerMutation() {
  const transport = useChatTransport();
  return useMutation({
    mutationFn: transport.cancelSteer,
  });
}

export interface ArmSteerParams {
  conversationId: string;
  steerId: string;
  /** Exact generation that owns this steer receipt. */
  generationCreatedAt?: number;
}

export interface ArmSteerResponse {
  generationProtocolVersion?: number;
  armed?: boolean;
  code?: string;
  preemptRevision?: number;
}

/**
 * Escalates a still-queued steer to an interrupt IN PLACE: the server flips
 * `preempt` on the existing item, so its FIFO position, id, and timestamp all
 * survive. `armed: false` is not an error — the steer already injected, was
 * cancelled, or the deployment cannot seal mid-stream (`PREEMPT_UNSUPPORTED`).
 */
export const armSteerMessage = async (params: ArmSteerParams): Promise<ArmSteerResponse> => {
  return postGenerationRequest<ArmSteerResponse>(
    `${apiBaseUrl()}/api/agents/chat/steer/arm`,
    params,
  );
};

export function useArmSteerMutation() {
  const transport = useChatTransport();
  return useMutation({
    mutationFn: transport.armSteer,
  });
}
