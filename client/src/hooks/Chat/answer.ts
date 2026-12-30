import { useCallback, useMemo, useRef, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useFollowChat } from '@librechat/chat/react';
import { useQueryClient } from '@tanstack/react-query';
import { createGenerationTransport } from '@librechat/chat';
import type { ChatFinishResult, ChatTransport } from '@librechat/chat';
import type { ChatEvent, TMessage } from 'librechat-data-provider';
import { useAnsweringRun, fetchStreamStatus } from '~/data-provider';
import { useChatTransport } from '~/Providers/ChatTransportContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';

/** What such a run asks its owner is answered on the review page, so the row shows no controls. */
function withoutQuestions(event: ChatEvent): ChatEvent | null {
  if (event.type === 'pending_action') return null;
  if (event.type !== 'sync' || event.data.resumeState?.pendingAction == null) return event;
  const resumeState = { ...event.data.resumeState, pendingAction: undefined };
  return { ...event, data: { ...event.data, resumeState } };
}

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
export default function useAnswer(
  question: TMessage,
): { content?: TMessage['content']; startedAt?: number } | undefined {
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
    await queryClient.invalidateQueries(messages);
    void queryClient.refetchQueries([QueryKeys.activeJobs]);
    return queryClient.getQueryData<TMessage[]>(messages) ?? [question];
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
  const answer = messages.find(
    ({ isCreatedByUser, parentMessageId }) =>
      !isCreatedByUser && parentMessageId === question.messageId,
  );
  return answer && { content: answer.content, startedAt };
}
