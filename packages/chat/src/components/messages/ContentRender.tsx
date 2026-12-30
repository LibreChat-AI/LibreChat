import { useCallback, useMemo, memo } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { NamedExoticComponent } from 'react';
import type { TMessageProps, TMessageChatContext } from '../../react/messages/types';
import type { MessageIconData } from '../../react/messages/host';
import PromptCacheResetNotice, { hasPromptCacheReset } from '../parts/PromptCacheResetNotice';
import ContentFilterNotice, { isContentFilteredMessage } from '../parts/ContentFilterNotice';
import PdfImageLimitNotice, { getPdfImageLimitFiles } from '../parts/PdfImageLimitNotice';
import RefusedServersNotice, { getRefusedServers } from '../parts/RefusedServersNotice';
import { areMessageFieldsEqual, isSameTailRelation } from '../../react/messages/equal';
import { shouldShowUnfinishedNotice } from '../../core/parts/unfinished';
import useContentMetadata from '../../react/messages/useContentMetadata';
import ResumeAuthorHeader from '../parts/ResumeAuthorHeader';
import { useMessagesHost } from '../../react/messages/host';
import useMessageActions from './useMessageActions';
import { UnfinishedMessage } from './MessageBody';
import useAttachments from './useAttachments';
import HoverButtons from './HoverButtons';
import ContentRow from './ContentRow';

/**
 * The one header every assistant message hands its parts. It reads the author from
 * `AuthorContext`, so the author resolving after paint cannot break the parts' memo.
 */
const RESUME_AUTHOR_HEADER = <ResumeAuthorHeader />;

type ContentRenderProps = {
  message?: TMessage;
  /**
   * Effective isSubmitting: false for non-latest messages, real value for latest.
   * Computed by the wrapper (MessageContent.tsx) so this memo'd component only re-renders
   * when the value actually matters.
   */
  isSubmitting?: boolean;
  /** Effective isResuming: true for the tail while reload/navigation resume check is pending. */
  isResuming?: boolean;
  /** Stable context object from wrapper, avoids ChatContext subscription inside memo */
  chatContext: TMessageChatContext;
  /** The thread's tail; the comparator re-renders only when this row's relation to it changes */
  latestMessageId?: string;
  latestMessageDepth?: number;
} & Pick<
  TMessageProps,
  'currentEditId' | 'setCurrentEditId' | 'siblingIdx' | 'setSiblingIdx' | 'siblingCount'
>;

/**
 * Custom comparator for React.memo: compares `message` by key fields instead of reference
 * because `buildTree` creates new message objects on every streaming update for ALL messages.
 */
function areContentRenderPropsEqual(prev: ContentRenderProps, next: ContentRenderProps): boolean {
  if (prev.isSubmitting !== next.isSubmitting) {
    return false;
  }
  if (prev.isResuming !== next.isResuming) {
    return false;
  }
  if (prev.chatContext !== next.chatContext) {
    return false;
  }
  if (prev.siblingIdx !== next.siblingIdx) {
    return false;
  }
  if (prev.siblingCount !== next.siblingCount) {
    return false;
  }
  if (prev.currentEditId !== next.currentEditId) {
    return false;
  }
  if (prev.setSiblingIdx !== next.setSiblingIdx) {
    return false;
  }
  if (prev.setCurrentEditId !== next.setCurrentEditId) {
    return false;
  }

  return areMessageFieldsEqual(prev.message, next.message) && isSameTailRelation(prev, next);
}

const ContentRender: NamedExoticComponent<ContentRenderProps> = memo(function ContentRender({
  message: msg,
  siblingIdx,
  siblingCount,
  setSiblingIdx,
  currentEditId,
  setCurrentEditId,
  isSubmitting = false,
  isResuming = false,
  chatContext,
  latestMessageId,
  latestMessageDepth,
}: ContentRenderProps) {
  const { attachments, searchResults } = useAttachments({
    messageId: msg?.messageId,
    attachments: msg?.attachments,
  });
  const {
    edit,
    index,
    agent,
    enterEdit,
    conversation,
    messageLabel,
    handleContinue,
    handleFeedback,
    copyToClipboard,
    getCanCopy,
    regenerateMessage,
    hasConfiguredSender,
  } = useMessageActions({
    message: msg,
    searchResults,
    currentEditId,
    setCurrentEditId,
    chatContext,
  });
  const host = useMessagesHost();
  const maximizeChatSpace = host.useMaximizeChatSpace();
  const hideSelectedAuthor = host.useHideSelectedAuthor();
  const selectedSender = host.useSelectedSender(conversation ?? null);

  const handleRegenerateMessage = useCallback(() => regenerateMessage(), [regenerateMessage]);
  const getLatestMessageId = useCallback(() => chatContext.latestMessageId, [chatContext]);
  const isLast = useMemo(
    () => !(msg?.children?.length ?? 0) && (msg?.depth === latestMessageDepth || msg?.depth === -1),
    [msg?.children, msg?.depth, latestMessageDepth],
  );
  const isLatestMessage = msg?.messageId === latestMessageId;

  const iconData: MessageIconData = useMemo(
    () => ({
      endpoint: msg?.endpoint ?? conversation?.endpoint,
      model: msg?.model ?? conversation?.model,
      iconURL: msg?.iconURL,
      modelLabel: messageLabel,
      isCreatedByUser: msg?.isCreatedByUser,
    }),
    [
      messageLabel,
      conversation?.endpoint,
      conversation?.model,
      msg?.model,
      msg?.iconURL,
      msg?.endpoint,
      msg?.isCreatedByUser,
    ],
  );

  const { hasParallelContent } = useContentMetadata(msg);

  if (!msg) {
    return null;
  }

  return (
    <ContentRow
      message={msg}
      conversation={conversation ?? null}
      index={index}
      label={messageLabel ?? ''}
      iconData={iconData}
      agent={agent}
      hasConfiguredSender={hasConfiguredSender}
      hideSelectedAuthor={hideSelectedAuthor}
      selectedSender={selectedSender}
      isLast={isLast}
      isLatestMessage={isLatestMessage}
      isSubmitting={isSubmitting}
      edit={edit}
      enterEdit={enterEdit}
      siblingIdx={siblingIdx}
      siblingCount={siblingCount}
      setSiblingIdx={setSiblingIdx}
      attachments={attachments}
      searchResults={searchResults}
      hasParallelContent={hasParallelContent}
      fullWidth={maximizeChatSpace}
      toolbar={
        <HoverButtons
          index={index}
          message={msg}
          isEditing={edit}
          enterEdit={enterEdit}
          conversation={conversation ?? null}
          regenerate={handleRegenerateMessage}
          copyToClipboard={copyToClipboard}
          getCanCopy={getCanCopy}
          handleContinue={handleContinue}
          latestMessageId={latestMessageId}
          getLatestMessageId={getLatestMessageId}
          handleFeedback={handleFeedback}
          isLast={isLast}
        />
      }
      authorHeader={RESUME_AUTHOR_HEADER}
      createdAt={msg.createdAt ?? msg.clientTimestamp}
      body={
        !edit && msg.isCreatedByUser && msg.privacyRevision
          ? host.renderPrivateText({ message: msg })
          : undefined
      }
      notice={(() => {
        const showReset = !msg.isCreatedByUser && hasPromptCacheReset(msg);
        const showRefused = !msg.isCreatedByUser && getRefusedServers(msg).length > 0;
        const showPdfImageLimit = !msg.isCreatedByUser && getPdfImageLimitFiles(msg).length > 0;
        const pending = isSubmitting || isResuming;
        /** Message-level outcomes render here rather than inside `ContentParts`, which
         *  also serves surfaces (subagent panels, search) that have no message row behind them. */
        const showUnfinished =
          msg.content != null && !edit && !pending && shouldShowUnfinishedNotice(msg);
        const showFiltered =
          msg.content != null && !pending && !showUnfinished && isContentFilteredMessage(msg);
        if (!showReset && !showRefused && !showPdfImageLimit && !showUnfinished && !showFiltered) {
          return undefined;
        }
        return (
          <>
            {showReset && <PromptCacheResetNotice message={msg} />}
            {showRefused && <RefusedServersNotice message={msg} />}
            {showPdfImageLimit && <PdfImageLimitNotice message={msg} />}
            {showUnfinished && <UnfinishedMessage message={msg} />}
            {showFiltered && <ContentFilterNotice message={msg} />}
          </>
        );
      })()}
    />
  );
}, areContentRenderPropsEqual);
ContentRender.displayName = 'ContentRender';

export default ContentRender;
