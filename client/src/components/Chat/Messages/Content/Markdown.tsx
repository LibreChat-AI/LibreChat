/* The chat package's reply renderer; this app's artifacts, citations and embedded resources reach
 * it through the extensions `./markdownConfig` registers. A reply to an integration query (Gmail,
 * Sheets, YouTube) also shows the query's processing steps above its text. */
import './markdownConfig';
import { memo, useContext, useMemo } from 'react';
import { Markdown as ChatMarkdown } from '@librechat/chat/components';
import { ChatContext, useOptionalMessagesOperations } from '@librechat/chat/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { MarkdownProps } from '@librechat/chat/components';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import IntegrationThinking from './IntegrationThinking';

type IntegrationType = 'gmail' | 'sheets' | 'youtube';

/** What an integration query leaves in the reply's metadata. */
type IntegrationMetadata = {
  rawData?: unknown;
  model?: string;
  reason?: string;
  success?: boolean;
  thinking?: string;
};

const isIntegrationType = (value?: string | null): value is IntegrationType =>
  value === 'gmail' || value === 'sheets' || value === 'youtube';

/** The integration a reply answers: the message's flag, then the conversation's, then a marker
 *  in the endpoint name. */
function getIntegrationType(
  message: TMessage | undefined,
  conversation: TConversation | null | undefined,
): IntegrationType | null {
  if (!message) {
    return null;
  }
  if (isIntegrationType(message.integrationType)) {
    return message.integrationType;
  }
  if (isIntegrationType(conversation?.integrationType)) {
    return conversation.integrationType;
  }
  const endpoint = (message.endpoint || conversation?.endpoint || '').toLowerCase();
  if (endpoint.includes('gmail')) return 'gmail';
  if (endpoint.includes('sheets')) return 'sheets';
  if (endpoint.includes('youtube')) return 'youtube';
  return null;
}

const Markdown = memo(function Markdown({ content = '', isLatestMessage }: MarkdownProps) {
  const { useMessage } = useMessagePartsHost();
  const { messageId, isSubmitting = false } = useMessage();
  const { getMessages } = useOptionalMessagesOperations();
  const conversation = useContext(ChatContext)?.conversation;
  /* Content parts render through the package's Text, which passes no message, so it is looked up
   * by id. Re-read when streaming ends so the final message's integration fields are seen. */
  const message = useMemo(
    () => (messageId ? getMessages()?.find((m) => m.messageId === messageId) : undefined),
    // isSubmitting is a re-read trigger only: getMessages() is a getter, not reactive state
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messageId, getMessages, isSubmitting],
  );
  const integrationType = getIntegrationType(message, conversation);

  if (integrationType == null || (content === '' && !isLatestMessage)) {
    return <ChatMarkdown content={content} isLatestMessage={isLatestMessage} />;
  }

  const metadata = message?.metadata as IntegrationMetadata | undefined;
  const thinkingProps = {
    integrationType,
    realTimeSteps: message?.realTimeSteps,
    rawData: metadata?.rawData,
    model: metadata?.model,
    reason: metadata?.reason,
    success: metadata?.success,
    thinking: metadata?.thinking,
  };

  if (content === '') {
    return (
      <div className="absolute">
        <IntegrationThinking isComplete={false} {...thinkingProps} />
      </div>
    );
  }

  return (
    <div className="relative">
      <div className="mb-4">
        <IntegrationThinking isComplete {...thinkingProps} />
      </div>
      <ChatMarkdown content={content} isLatestMessage={isLatestMessage} />
    </div>
  );
});
Markdown.displayName = 'Markdown';

export default Markdown;
