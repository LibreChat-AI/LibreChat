import { useMemo, Fragment } from 'react';
import { ContentTypes, withoutFilePlaceholders } from 'librechat-data-provider';
import { ContentFilterNotice, isContentFilteredMessage } from '@librechat/chat/components';
import { recoveredCalls, withoutQuietGuide, shouldShowUnfinishedNotice } from '@librechat/chat';
import {
  RecoveredContext,
  MessageContext,
  MessagePartIndex,
  useMessageContext,
} from '@librechat/chat/react';
import type { Agents, TMessage, TAttachment, SearchResultData } from 'librechat-data-provider';
import type { ReactNode, ReactElement } from 'react';
import { cn, mapAttachments, buildAttachmentsByName, buildFilesByName } from '~/utils';
import { ErrorSourceProvider } from '~/components/Messages/Content/Error/source';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import { ErrorMessage, UnfinishedMessage } from './MessageContent';
import { MediaContext, SearchContext } from '~/Providers';
import MarkdownLite from './MarkdownLite';
import { AgentUpdate } from './Parts';
import Part from './Part';

/**
 * Whether this message falls through to the unconditional `MarkdownLite`
 * branch below, which renders markdown for either author regardless of
 * `enableUserMsgMarkdown`. Callers that copy the message need the same answer.
 */
export const rendersMarkdownLite = (message: TMessage): boolean =>
  message.error !== true && (!Array.isArray(message.content) || message.content.length === 0);

const SearchContent = ({
  message,
  attachments,
  searchResults,
  authorHeader,
}: {
  message: TMessage;
  attachments?: TAttachment[];
  searchResults?: { [key: string]: SearchResultData };
  /** Author icon + label re-rendered before content that resumes after an inline steer. */
  authorHeader?: ReactNode;
}) => {
  const { enableUserMsgMarkdown } = useMessagePartsHost().useUserTextPreferences();
  const messageContext = useMessageContext();
  const { messageId } = message;
  const scopedMessageContext = useMemo(
    () =>
      messageContext.messageId === messageId ? messageContext : { ...messageContext, messageId },
    [messageContext, messageId],
  );

  const attachmentMap = useMemo(() => mapAttachments(attachments ?? []), [attachments]);
  const mediaAttachments = attachments ?? message.attachments;
  const attachmentsByName = useMemo(
    () => buildAttachmentsByName(mediaAttachments),
    [mediaAttachments],
  );
  const filesByName = useMemo(() => buildFilesByName(mediaAttachments), [mediaAttachments]);
  const media = useMemo(
    () => ({ attachmentsByName, filesByName }),
    [attachmentsByName, filesByName],
  );

  // The shared transcript and search results render individual rows outside ContentParts.
  const recovered = useMemo(() => recoveredCalls(message.content ?? []), [message.content]);
  const showUnfinished = shouldShowUnfinishedNotice(message);

  if (Array.isArray(message.content) && message.content.length > 0) {
    const shown = withoutQuietGuide(withoutFilePlaceholders(message.content, message.files)) ?? [];
    const parts = shown.flatMap((part, index) => (part != null ? [{ part, index }] : []));
    /** Active agent from the latest preceding AGENT_UPDATE: post-steer content
     *  after a handoff belongs to that agent, not the message-level author.
     *  Captured BEFORE the current part's own handoff applies, mirroring
     *  `ContentParts`' `postSteerAuthors` scan. */
    let activeAgentId: string | undefined;
    return (
      <RecoveredContext.Provider value={recovered}>
        <ErrorSourceProvider message={message}>
          <MessageContext.Provider value={scopedMessageContext}>
            <MediaContext.Provider value={media}>
              <SearchContext.Provider value={{ searchResults }}>
                {parts.map(({ part, index }, idx) => {
                  const toolCallId =
                    part.type === ContentTypes.TOOL_CALL
                      ? ((part.tool_call as Agents.ToolCall | undefined)?.id ?? '')
                      : '';
                  const partAttachments = attachmentMap[toolCallId];
                  const resumesAfterSteer =
                    authorHeader != null &&
                    idx > 0 &&
                    parts[idx - 1].part.type === ContentTypes.STEER &&
                    part.type !== ContentTypes.STEER;
                  const resumeAgentId = resumesAfterSteer ? activeAgentId : undefined;
                  if (part.type === ContentTypes.AGENT_UPDATE) {
                    activeAgentId = part[ContentTypes.AGENT_UPDATE]?.agentId || undefined;
                  }
                  const partElement: ReactElement = (
                    <Part
                      key={`display-${messageId}-${idx}`}
                      showCursor={false}
                      isSubmitting={false}
                      isCreatedByUser={message.isCreatedByUser}
                      attachments={partAttachments}
                      part={part}
                    />
                  );
                  /** An error part resolves the agent a handoff made active from its own position,
                   *  which it reads from the message context. `index` is that position in
                   *  `message.content`; `idx` only counts what is shown. */
                  const rendered: ReactElement =
                    part.type === ContentTypes.ERROR ? (
                      <MessagePartIndex key={`display-${messageId}-${idx}`} index={index}>
                        {partElement}
                      </MessagePartIndex>
                    ) : (
                      partElement
                    );
                  if (!resumesAfterSteer) {
                    return rendered;
                  }
                  return (
                    <Fragment key={`display-${messageId}-${idx}`}>
                      {resumeAgentId != null ? (
                        <AgentUpdate currentAgentId={resumeAgentId} />
                      ) : (
                        authorHeader
                      )}
                      {rendered}
                    </Fragment>
                  );
                })}
                {showUnfinished && (
                  <UnfinishedMessage message={message} key={`unfinished-${messageId}`} />
                )}
                {!showUnfinished && isContentFilteredMessage(message) && (
                  <ContentFilterNotice message={message} />
                )}
              </SearchContext.Provider>
            </MediaContext.Provider>
          </MessageContext.Provider>
        </ErrorSourceProvider>
      </RecoveredContext.Provider>
    );
  }

  /** A failed row persists its failure as text, which only the error dispatcher can read. */
  if (message.error === true) {
    return <ErrorMessage message={message} text={message.text ?? ''} />;
  }

  const text = message.text || '';

  return (
    <MediaContext.Provider value={media}>
      {(!showUnfinished || text.length > 0) && (
        <div
          className={cn(
            'markdown prose light w-full break-words',
            message.isCreatedByUser && !enableUserMsgMarkdown && 'whitespace-pre-wrap',
            'text-text-primary',
          )}
          dir="auto"
        >
          <MarkdownLite content={text} />
        </div>
      )}
      {showUnfinished && <UnfinishedMessage message={message} />}
      {!showUnfinished && isContentFilteredMessage(message) && (
        <ContentFilterNotice message={message} />
      )}
    </MediaContext.Provider>
  );
};

export default SearchContent;
