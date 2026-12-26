import React from 'react';
import type { NamedExoticComponent, ReactElement } from 'react';
import type { TMessageProps } from '../../react/messages/types';
import useMemoizedChatContext from '../../react/messages/useMemoizedChatContext';
import useMessageProcess from '../../react/messages/useMessageProcess';
import { areMessageRowPropsEqual } from '../../react/messages/equal';
import ContentRender from './ContentRender';

const MessageContainer = React.memo(function MessageContainer({
  handleScroll,
  children,
}: {
  handleScroll: (event?: unknown) => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="text-text-primary w-full border-0 bg-transparent"
      onWheel={handleScroll}
      onTouchMove={handleScroll}
    >
      {children}
    </div>
  );
});

function MessageContent(props: TMessageProps): ReactElement | null {
  const { handleScroll, isSubmitting } = useMessageProcess({
    message: props.message,
  });
  const { message } = props;
  const {
    chatContext,
    effectiveIsSubmitting,
    effectiveIsResuming,
    latestMessageId,
    latestMessageDepth,
  } = useMemoizedChatContext(message, isSubmitting);

  if (!message || typeof message !== 'object') {
    return null;
  }

  return (
    <MessageContainer handleScroll={handleScroll}>
      <div className="m-auto justify-center px-4 py-3 sm:px-0">
        <ContentRender
          {...props}
          chatContext={chatContext}
          isSubmitting={effectiveIsSubmitting}
          isResuming={effectiveIsResuming}
          latestMessageId={latestMessageId}
          latestMessageDepth={latestMessageDepth}
        />
      </div>
    </MessageContainer>
  );
}

const MemoizedMessageContent: NamedExoticComponent<TMessageProps> = React.memo(
  MessageContent,
  areMessageRowPropsEqual,
);

export default MemoizedMessageContent;
