import { useMemo } from 'react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { useMessagesHost } from '../../react/messages/host';
import { useChatContext } from '../../react/chat/context';
import Waiting, { withoutWaitingCalls } from './Waiting';
import { useMessagePartsHost } from '../../react/host';
import StopAnswer from './StopAnswer';
import ContentRow from './ContentRow';
import EmptyText from '../EmptyText';

export type AnsweringProps = {
  messages?: TMessage[] | null;
  fullWidth: boolean;
};

const none = (): boolean => false;
const unfollowed = (): undefined => undefined;
const noEdit = (): void => undefined;

function AnsweringRow({
  question,
  fullWidth,
}: {
  question: TMessage;
  fullWidth: boolean;
}): ReactElement {
  const { index, conversation } = useChatContext();
  const host = useMessagesHost();
  const { useAnswer = unfollowed } = host;
  const { messageId, content: written, startedAt, waiting, stop } = useAnswer(question) ?? {};
  const content = useMemo(
    () => (waiting ? withoutWaitingCalls(written) : written),
    [waiting, written],
  );
  const hasContent = content != null && content.length > 0;
  const isWriting = hasContent && !waiting;
  const wait = waiting ? <></> : <EmptyText underHeaderIcon />;
  const saved = useMessagePartsHost().useAgent(conversation?.agent_id ?? '');
  const agent = isAgentsEndpoint(conversation?.endpoint) ? saved : undefined;
  const label = agent?.name ?? '';
  const message = useMemo<TMessage>(
    () => ({
      messageId: messageId ?? `${question.messageId}_answering`,
      parentMessageId: question.messageId,
      conversationId: question.conversationId,
      sender: label,
      text: '',
      isCreatedByUser: false,
      ...(hasContent && { content }),
    }),
    [question.messageId, question.conversationId, label, messageId, hasContent, content],
  );
  const iconData = useMemo(
    () => ({
      endpoint: conversation?.endpoint,
      model: conversation?.model,
      modelLabel: label,
      isCreatedByUser: false,
    }),
    [conversation?.endpoint, conversation?.model, label],
  );
  return (
    <div
      className="text-text-primary w-full border-0 bg-transparent"
      data-testid="answering"
      /* Read out as a whole on every change, so only the wait is one. */
      role={hasContent ? undefined : 'status'}
      aria-busy={isWriting || undefined}
    >
      <div className="m-auto justify-center px-4 py-3 sm:px-0">
        <ContentRow
          message={message}
          conversation={conversation}
          index={index}
          label={label}
          iconData={iconData}
          agent={agent}
          hasConfiguredSender={false}
          hideSelectedAuthor={host.useHideSelectedAuthor()}
          isLast
          isLatestMessage={hasContent}
          isSubmitting={isWriting}
          startedAt={startedAt}
          edit={false}
          enterEdit={noEdit}
          hasParallelContent={false}
          fullWidth={fullWidth}
          toolbar={stop ? <StopAnswer {...stop} /> : null}
          notice={waiting && <Waiting {...waiting} />}
          body={hasContent ? undefined : wait}
        />
      </div>
    </div>
  );
}

/**
 * The row of an answer that another program asked for, as with a run started through the API: the
 * author and the waiting dot a sent message gets, under the question, then the answer as it is
 * written where the host can follow it. It leaves when the answer is read or the run is over.
 */
export default function Answering({ messages, fullWidth }: AnsweringProps): ReactElement | null {
  const { conversation, isSubmitting, latestMessageId, getMessages } = useChatContext();
  const { useIsAnswering = none } = useMessagesHost();
  const answering = useIsAnswering(conversation?.conversationId);
  const byId = (id?: string | null) => messages?.find(({ messageId }) => messageId === id);
  /** What a waiting run stored of its answer is left out of the list, so its question is asked for. */
  const question =
    answering && !isSubmitting
      ? (byId(latestMessageId) ??
        byId(
          getMessages?.()?.find(({ messageId }) => messageId === latestMessageId)?.parentMessageId,
        ))
      : undefined;
  if (
    question?.isCreatedByUser !== true ||
    question.conversationId !== conversation?.conversationId
  ) {
    return null;
  }
  return <AnsweringRow key={question.messageId} question={question} fullWidth={fullWidth} />;
}
