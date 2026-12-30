import { useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import {
  isRetiredEndpoint,
  isEphemeralAgentId,
  withoutFilePlaceholders,
} from 'librechat-data-provider';
import type {
  AgentDisplay,
  TMessage,
  TAttachment,
  TConversation,
  SearchResultData,
} from 'librechat-data-provider';
import type { ComponentProps, ReactNode } from 'react';
import type { MessageIconData } from '../../react/messages/host';
import type { WakeupTask } from '../../core/parts/wakeup';
import type { TAskFunction } from '../../core';
import { getHeaderPrefixForScreenReader, getMessageAriaLabel } from './labels';
import { ErrorSourceProvider } from '../../react/messages/error';
import { parseWakeupMessage } from '../../core/parts/wakeup';
import { useMessagesHost } from '../../react/messages/host';
import { AuthorContext } from '../../react/messages/author';
import { renderMessageIcon } from '../icons/MessageIcon';
import { renderContentParts } from '../contentRenderer';
import { resolveHeaderHoverLabel } from './HeaderLabel';
import { useMessagePartsHost } from '../../react/host';
import { renderMessageBody } from './MessageBody';
import MessageFooter from './MessageFooter';
import { renderWakeup } from './Wakeup';
import MessageRow from './MessageRow';
import WakeupRow from './WakeupRow';

/**
 * A message row whose body is its content parts: what the app's row hooks resolved for it. A
 * message with no content parts, such as a prompt, draws its text with the messages host's body
 * (the package's `MessageBody` by default). Its body gets no `ask`, so a row asked to edit one
 * draws the host's `renderMessageEditor`, which sends through its own means. A wake-up turn a
 * finished task posted draws its card (the package's `Wakeup` by default) in the row the thread
 * gives it.
 */
export type ContentRowProps = {
  message: TMessage;
  conversation: TConversation | null;
  /** The pane the row renders in. */
  index: number;
  /** The author's name, also the icon's model label. */
  label: string;
  iconData: MessageIconData;
  agent?: AgentDisplay;
  /** Whether the sender's name comes from configuration rather than the model. */
  hasConfiguredSender: boolean;
  /** Drops the avatar and name from a turn by the agent the header's model selector shows. */
  hideSelectedAuthor?: boolean;
  /** The sender a response sent under the conversation's current selection carries; one written
   *  under another spec on the same model carries another. */
  selectedSender?: string;
  isLast: boolean;
  isLatestMessage: boolean;
  isSubmitting: boolean;
  /** When the answer was begun, for one that this page did not ask for. */
  startedAt?: number;
  edit: boolean;
  enterEdit: (cancel?: boolean) => void;
  siblingIdx?: number;
  siblingCount?: number;
  setSiblingIdx?: ((value: number) => void) | null;
  attachments?: TAttachment[];
  searchResults?: Record<string, SearchResultData>;
  /** Whether the content lays out agent columns side by side, which widens the row. */
  hasParallelContent: boolean;
  /** Whether the viewer widened the chat to the full window. */
  fullWidth: boolean;
  /** The row's hover actions, drawn at the end of the footer (the package's `HoverButtons`). */
  toolbar: ReactNode;
  /** The header restated before content that resumes after a steer; assistant rows only. */
  authorHeader?: ReactNode;
  /** Client-only parent anchor carried by one response while its server identities hydrate. */
  renderOwnerId?: string;
  /** Forwarded to the parts as the time parallel column headers show. */
  createdAt?: string | null;
  /** Replaces the content parts, for a body the app draws itself (a private prompt). */
  body?: ReactNode;
  /** A message-level outcome drawn after the content. */
  notice?: ReactNode;
};

/** A row drawn outside the chat's context cannot resubmit through `ask`. */
const noAsk: TAskFunction = () => undefined;
const noSiblings = (): void => undefined;
const noEndpointsConfig = () => undefined;

/** A subagent's wake-up row, named and drawn as the subagent; only such a row reads the agents. */
function SubagentWakeupRow(
  props: Omit<ComponentProps<typeof WakeupRow>, 'agentsMap'> & { task: WakeupTask },
): ReactNode {
  const agentsMap = useMessagesHost().useAgentsMap();
  return <WakeupRow {...props} agentsMap={agentsMap} />;
}

/** Whether a response came from the conversation's own selection: the saved agent the selector
 *  shows, or, with no saved agent, the spec or endpoint and model it runs, under the sender that
 *  selection writes. A turn by another agent, from another spec on the same model, a subagent's
 *  read-only thread (whose header has no selector), side-by-side agent columns and an added
 *  conversation (index > 0) all keep their author. A sender missing on either side, as on a
 *  response still streaming, does not tell the authors apart. */
function isSelectedAuthor({
  agent,
  index,
  message,
  conversation,
  selectedSender,
  hasParallelContent,
}: Pick<
  ContentRowProps,
  'agent' | 'index' | 'message' | 'conversation' | 'selectedSender' | 'hasParallelContent'
>): boolean {
  if (message.isCreatedByUser === true || conversation == null) {
    return false;
  }
  if (
    conversation.subagentThread != null ||
    isRetiredEndpoint(conversation.endpoint) ||
    isRetiredEndpoint(conversation.endpointType)
  ) {
    return false;
  }
  if (agent != null) {
    return agent.id === conversation.agent_id;
  }
  /** A spec or endpoint turn runs as an ephemeral agent, whose id the server saves on the
   *  conversation; only a saved agent is another author. */
  if (conversation.agent_id != null && !isEphemeralAgentId(conversation.agent_id)) {
    return false;
  }
  return (
    index === 0 &&
    !hasParallelContent &&
    (message.endpoint ?? conversation.endpoint) === conversation.endpoint &&
    (message.model ?? conversation.model) === conversation.model &&
    (!message.sender || !selectedSender || message.sender === selectedSender)
  );
}

/**
 * The row of a message rendered from content parts: header, parts and footer (elapsed time,
 * sibling navigation and the caller's toolbar, through `MessageFooter`). The parts render through the host's content-parts
 * slot, inside the author and error-source contexts their headers and error cards read.
 */
export default function ContentRow({
  message,
  conversation,
  index,
  label,
  iconData,
  agent,
  hasConfiguredSender,
  hideSelectedAuthor = false,
  selectedSender,
  isLast,
  isLatestMessage,
  isSubmitting,
  startedAt,
  edit,
  enterEdit,
  siblingIdx,
  siblingCount,
  setSiblingIdx,
  attachments,
  searchResults,
  hasParallelContent,
  fullWidth,
  toolbar,
  authorHeader,
  renderOwnerId,
  createdAt,
  body,
  notice,
}: ContentRowProps): ReactNode {
  const localize = useLocalize();
  const host = useMessagePartsHost();
  const {
    renderMessageBody: renderBody = renderMessageBody,
    renderMessageIcon: renderIcon,
    renderWakeup: renderWakeupCard = renderWakeup,
    useEndpointsConfig = noEndpointsConfig,
  } = useMessagesHost();
  const endpointsConfig = useEndpointsConfig() ?? undefined;
  const textOnly = body == null && message.content == null;
  /** Only a row with no content parts can be a wake-up, so a parts row parses nothing. */
  const wakeup = useMemo(
    () => (textOnly ? parseWakeupMessage(message) : null),
    [textOnly, message],
  );
  /** The file cards say what the placeholders of an API question say. */
  const content = useMemo(
    () => withoutFilePlaceholders(message.content, message.files),
    [message.content, message.files],
  );
  const showThinking = host.useShowThinking();
  const autoExpandTools = host.useAutoExpandTools();
  const isCreatedByUser = message.isCreatedByUser === true;
  const authorHidden =
    hideSelectedAuthor &&
    isSelectedAuthor({
      agent,
      index,
      message,
      conversation,
      selectedSender,
      hasParallelContent,
    });

  const author = useMemo(
    () => ({
      icon: (renderIcon ?? renderMessageIcon)({ iconData, agent }),
      label,
    }),
    [renderIcon, iconData, agent, label],
  );

  const subagentTask = wakeup?.kind === 'subagent' ? wakeup.tasks[0] : undefined;
  /** A background task's wake-up has no author to name: it reads as a system turn. */
  const isUserSide = isCreatedByUser && (wakeup == null || subagentTask != null);
  const rowProps: Omit<ComponentProps<typeof MessageRow>, 'children'> = {
    message: wakeup == null ? message : undefined,
    id: message.messageId,
    icon: author.icon,
    label: author.label,
    hoverLabel: resolveHeaderHoverLabel(
      endpointsConfig,
      message.endpoint ?? conversation?.endpoint,
      hasConfiguredSender,
      agent?.model,
      message.model,
      conversation?.model,
    ),
    authorHidden,
    timestamp: message.createdAt ?? message.clientTimestamp,
    ariaLabel: getMessageAriaLabel(message, localize),
    headerPrefix: getHeaderPrefixForScreenReader(message, localize),
    isCreatedByUser,
    hasParallelContent,
    fullWidth,
    isEditing: edit,
    systemLabel:
      wakeup != null && subagentTask == null ? localize('com_ui_system_event') : undefined,
    footer: (
      <MessageFooter
        index={index}
        isSubmitting={isSubmitting}
        isLatestMessage={isLatestMessage}
        startedAt={startedAt}
        isCreatedByUser={message.isCreatedByUser}
        isUserSide={isUserSide}
        siblingsLast={wakeup == null ? undefined : isUserSide}
        siblingIdx={siblingIdx}
        siblingCount={siblingCount}
        setSiblingIdx={setSiblingIdx}
        toolbar={toolbar}
      />
    ),
  };

  if (wakeup != null) {
    const card = renderWakeupCard({
      display: wakeup,
      conversationId: conversation?.conversationId,
    });
    const conversationId = message.conversationId ?? conversation?.conversationId ?? '';
    return subagentTask == null ? (
      <MessageRow {...rowProps}>
        {card}
        {notice}
      </MessageRow>
    ) : (
      <SubagentWakeupRow {...rowProps} task={subagentTask} conversationId={conversationId}>
        {card}
        {notice}
      </SubagentWakeupRow>
    );
  }

  return (
    <MessageRow {...rowProps}>
      <AuthorContext.Provider value={author}>
        <ErrorSourceProvider message={message}>
          {body ??
            (message.content == null
              ? renderBody({
                  ask: noAsk,
                  edit,
                  isLast,
                  text: message.text || '',
                  message,
                  enterEdit,
                  error: message.error === true,
                  isSubmitting,
                  unfinished: message.unfinished === true,
                  isCreatedByUser,
                  siblingIdx: siblingIdx ?? 0,
                  setSiblingIdx: setSiblingIdx ?? noSiblings,
                })
              : (host.renderContentParts ?? renderContentParts)({
                  edit,
                  isLast,
                  enterEdit,
                  siblingIdx,
                  attachments,
                  searchResults,
                  isSubmitting,
                  isLatestMessage,
                  isCreatedByUser,
                  renderOwnerId,
                  createdAt,
                  showThinking,
                  authorHeader: isCreatedByUser || authorHidden ? undefined : authorHeader,
                  setSiblingIdx,
                  messageId: message.messageId,
                  manualSkills: message.manualSkills,
                  foldLiveActivity: !autoExpandTools,
                  conversationId: conversation?.conversationId ?? message.conversationId ?? null,
                  content: content ?? message.content,
                }))}
        </ErrorSourceProvider>
      </AuthorContext.Provider>
      {notice}
    </MessageRow>
  );
}
