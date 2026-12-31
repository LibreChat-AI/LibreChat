import { useCallback, useMemo, useRef, useState } from 'react';
import { useFollowChat } from '@librechat/chat/react';
import { useQueryClient } from '@tanstack/react-query';
import { createGenerationTransport } from '@librechat/chat';
import { ApprovalEvents, QueryKeys, apiBaseUrl } from 'librechat-data-provider';
import type { ChatFinishResult, ChatTransport } from '@librechat/chat';
import type { ChatEvent, TMessage } from 'librechat-data-provider';
import type { LiveAnswer } from '@librechat/chat/react';
import { useAnsweringRun, useIsStoppable, fetchStreamStatus } from '~/data-provider';
import { useResponseCancel, useResponseReview } from '~/data-provider/Responses';
import { useChatTransport } from '~/Providers/ChatTransportContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useAuthContext } from '~/hooks/AuthContext';

/** The end of a failed run is told before its error is stored, so that is looked for again. */
const READ_AGAIN_MS = [0, 300, 900];

const isQuestion = (frame: object): boolean =>
  'event' in frame && frame.event === ApprovalEvents.ON_PENDING_ACTION;

/** Whether the run waits for its owner, for an event of its stream that says so. */
function readWaits(event: ChatEvent): boolean | undefined {
  if (event.type === 'pending_action') return true;
  if (event.type === 'step') return false;
  if (event.type !== 'sync') return undefined;
  const { resumeState, pendingEvents } = event.data;
  return resumeState?.pendingAction != null || pendingEvents?.some(isQuestion) === true;
}

/** What such a run asks its owner is answered on the review page, so the row shows no controls. */
function withoutQuestions(event: ChatEvent): ChatEvent | null {
  if (event.type === 'pending_action') return null;
  if (event.type !== 'sync') return event;
  const { resumeState, pendingEvents } = event.data;
  return {
    ...event,
    data: {
      ...event.data,
      pendingEvents: pendingEvents?.filter((frame) => !isQuestion(frame)),
      resumeState: resumeState && {
        ...resumeState,
        pendingAction: undefined,
        replayEvents: resumeState.replayEvents?.filter((frame) => !isQuestion(frame)),
      },
    },
  };
}

const isAnswerTo =
  ({ messageId }: TMessage) =>
  (message: TMessage): boolean =>
    !message.isCreatedByUser && message.parentMessageId === messageId;

function readOnly(transport: ChatTransport, onWaits: (waits: boolean) => void): ChatTransport {
  return {
    ...transport,
    async reconnectToStream(request) {
      const stream = await transport.reconnectToStream(request);
      return (
        stream && {
          ...stream,
          async *[Symbol.asyncIterator]() {
            for await (const event of stream) {
              const waits = readWaits(event);
              if (waits != null) onWaits(waits);
              const shown = withoutQuestions(event);
              if (shown) yield shown;
            }
          },
        }
      );
    },
  };
}

/** How often a row that waits asks whether the run still does. The stream says when it goes on, but
 *  only once the call that waited has ended. */
const STILL_WAITS_MS = 10_000;

/** What the owner of a run can do about it from the row. */
function useOwnerSide(
  run: string | undefined,
  waits: boolean,
): Pick<LiveAnswer, 'waiting' | 'stop'> {
  const { user } = useAuthContext();
  const isStoppable = useIsStoppable(run);
  const review = useResponseReview(run ?? '', user?.id, user?.tenantId, {
    enabled: waits,
    intervalMs: STILL_WAITS_MS,
  });
  const { mutate, isLoading, isSuccess, isError } = useResponseCancel(
    run ?? '',
    user?.id,
    user?.tenantId,
  );
  const action = waits && review.data?.canSubmitDecision ? review.data.pendingAction : undefined;
  return useMemo(
    () => ({
      waiting:
        action && run
          ? {
              payload: action.payload,
              href: `${apiBaseUrl()}/responses/${encodeURIComponent(run)}/review`,
            }
          : undefined,
      stop: isStoppable
        ? { run: () => mutate(), isPending: isLoading || isSuccess, isError }
        : undefined,
    }),
    [action, run, isStoppable, mutate, isLoading, isSuccess, isError],
  );
}

/**
 * The answer so far of a run that another program started in the chat, under its question. It is
 * read from the run's own stream into a list of its own, so the chat's messages, its draft and its
 * composer are left alone. When the run is over the chat's messages are read again, and the row
 * keeps the answer until they hold it.
 */
export default function useAnswer(question: TMessage): LiveAnswer | undefined {
  const queryClient = useQueryClient();
  const wire = useChatTransport();
  const { token } = useChatSettings().auth;
  const run = useAnsweringRun(question.conversationId);
  const over = useRef<string>();
  const [startedAt, setStartedAt] = useState<number>();
  const [waits, setWaits] = useState(false);
  const { waiting, stop } = useOwnerSide(run, waits);
  const transport = useMemo(
    () =>
      readOnly(
        createGenerationTransport({
          wire: () => wire.stream({ token }),
          getStatus: fetchStreamStatus,
        }),
        setWaits,
      ),
    [wire, token],
  );
  const loadMessages = useCallback(async () => {
    const messages = [QueryKeys.messages, question.conversationId];
    if (over.current !== run) return [question];
    for (const delay of READ_AGAIN_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      await queryClient.invalidateQueries(messages, undefined, { throwOnError: true });
      const stored = queryClient.getQueryData<TMessage[]>(messages);
      if (stored?.some(isAnswerTo(question))) {
        void queryClient.refetchQueries([QueryKeys.activeJobs]);
        return stored;
      }
    }
    /** As after a failed read, the follower then keeps what it has shown. */
    throw new Error('The answer is not stored yet');
  }, [question, queryClient, run]);
  const onFinish = useCallback(
    ({ isDisconnect }: ChatFinishResult) => {
      if (!isDisconnect) over.current = run;
    },
    [run],
  );
  const { messages } = useFollowChat({
    id: run ?? '',
    enabled: run != null,
    live: true,
    transport,
    loadMessages,
    onFinish,
    onGeneration: (generation) => {
      if (generation) setStartedAt(generation.createdAt);
    },
  });
  const answer = messages.find(isAnswerTo(question));
  /** The answer is stored under the run's id, which what is opened from the row refers to. */
  return run ? { messageId: run, content: answer?.content, startedAt, waiting, stop } : undefined;
}
