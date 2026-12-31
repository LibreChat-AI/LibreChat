import { useCallback, useMemo, useRef, useState } from 'react';
import { useFollowChat } from '@librechat/chat/react';
import { useQueryClient } from '@tanstack/react-query';
import { createGenerationTransport } from '@librechat/chat';
import { ApprovalEvents, QueryKeys } from 'librechat-data-provider';
import type { ChatFinishResult, ChatTransport } from '@librechat/chat';
import type { ChatEvent, TMessage } from 'librechat-data-provider';
import type { LiveAnswer } from '@librechat/chat/react';
import { useAnsweringRun, fetchStreamStatus } from '~/data-provider';
import { useChatTransport } from '~/Providers/ChatTransportContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';

/** The end of a failed run is told before its error is stored, so that is looked for again. */
const READ_AGAIN_MS = [0, 300, 900];

const isQuestion = (frame: object): boolean =>
  'event' in frame && frame.event === ApprovalEvents.ON_PENDING_ACTION;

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

function readOnly(transport: ChatTransport): ChatTransport {
  return {
    ...transport,
    async reconnectToStream(request) {
      const stream = await transport.reconnectToStream(request);
      return (
        stream && {
          ...stream,
          async *[Symbol.asyncIterator]() {
            for await (const event of stream) {
              const shown = withoutQuestions(event);
              if (shown) yield shown;
            }
          },
        }
      );
    },
  };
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
  const transport = useMemo(
    () =>
      readOnly(
        createGenerationTransport({
          wire: () => wire.stream({ token }),
          getStatus: fetchStreamStatus,
        }),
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
  return answer && run ? { messageId: run, content: answer.content, startedAt } : undefined;
}
