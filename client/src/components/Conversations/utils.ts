import type { TConversation } from 'librechat-data-provider';

export type ConversationRenderProps = {
  conversation: TConversation;
  isGenerating?: boolean;
  isWorking?: boolean;
  isWaiting?: boolean;
  /** Announced on the row's focusable element, and it appears only once the
   *  owning list can act on it, so a change here has to reach the DOM. */
  keyShortcuts?: string;
  showProjectBadge?: boolean;
  /** The date a workspace page row shows, already formatted for the list's clock. */
  date?: { raw: string; label: string };
  /** Whether the row is laid out for the page layout's menu. */
  compact?: boolean;
};

export function areConversationIconFieldsEqual(
  prevConversation: TConversation,
  nextConversation: TConversation,
) {
  return (
    prevConversation.endpoint === nextConversation.endpoint &&
    prevConversation.endpointType === nextConversation.endpointType &&
    prevConversation.iconURL === nextConversation.iconURL &&
    prevConversation.model === nextConversation.model &&
    prevConversation.modelLabel === nextConversation.modelLabel &&
    prevConversation.chatGptLabel === nextConversation.chatGptLabel &&
    prevConversation.spec === nextConversation.spec &&
    prevConversation.agent_id === nextConversation.agent_id
  );
}

export function areConversationListItemFieldsEqual(
  prevConversation: TConversation,
  nextConversation: TConversation,
) {
  return (
    areConversationIconFieldsEqual(prevConversation, nextConversation) &&
    prevConversation.conversationId === nextConversation.conversationId &&
    prevConversation.title === nextConversation.title &&
    prevConversation.titleSetByUser === nextConversation.titleSetByUser &&
    prevConversation.chatProjectId === nextConversation.chatProjectId &&
    prevConversation.pinned === nextConversation.pinned &&
    prevConversation.isArchived === nextConversation.isArchived &&
    prevConversation.isShared === nextConversation.isShared &&
    prevConversation.createdAt === nextConversation.createdAt &&
    prevConversation.updatedAt === nextConversation.updatedAt &&
    /* Marking a conversation seen deliberately leaves `updatedAt` alone so the sidebar order
       holds, which means these have to be compared in their own right. */
    prevConversation.lastResponseAt === nextConversation.lastResponseAt &&
    prevConversation.lastResponseIsManual === nextConversation.lastResponseIsManual &&
    prevConversation.isMarkedUnread === nextConversation.isMarkedUnread &&
    prevConversation.lastSeenAt === nextConversation.lastSeenAt &&
    /* Attaching or detaching a workspace changes nothing else on the row, but it decides whether
       the row asks for a pull request, so it has to reach the render. */
    prevConversation.codeDecisionListed === nextConversation.codeDecisionListed &&
    prevConversation.codeEnvironmentMode === nextConversation.codeEnvironmentMode &&
    prevConversation.codeWorkspaces?.length === nextConversation.codeWorkspaces?.length &&
    /* The Slack mark is stamped without touching `updatedAt`. */
    prevConversation.channel?.channelId === nextConversation.channel?.channelId &&
    prevConversation.channel?.name === nextConversation.channel?.name
  );
}

export function areConversationRenderPropsEqual(
  prevProps: ConversationRenderProps,
  nextProps: ConversationRenderProps,
) {
  return (
    areConversationListItemFieldsEqual(prevProps.conversation, nextProps.conversation) &&
    prevProps.isGenerating === nextProps.isGenerating &&
    prevProps.isWorking === nextProps.isWorking &&
    prevProps.isWaiting === nextProps.isWaiting &&
    prevProps.keyShortcuts === nextProps.keyShortcuts &&
    prevProps.showProjectBadge === nextProps.showProjectBadge &&
    prevProps.compact === nextProps.compact &&
    prevProps.date?.raw === nextProps.date?.raw &&
    prevProps.date?.label === nextProps.date?.label
  );
}
