/** Themed message and part components. Populated as the components move in. */
export { FixContext } from './components/parts/Fix';
export { Part } from './components/Part';
export {
  default as ErrorMessage,
  ErrorBox,
  ERROR_CONNECTION_TEXT,
} from './components/errors/ErrorMessage';
export { default as ErrorText } from './components/errors/ErrorText';
export {
  ErrorBody,
  ErrorAction,
  ErrorActions,
  ErrorDetails,
  ErrorWithDetail,
} from './components/errors/parts';
export { ContentParts } from './components/ContentParts';
export { contentPartsRenderer } from './components/contentRenderer';
export type {
  ContentEditProps,
  ContentPartsProps,
  ContentPartsSlots,
  SubagentAttachmentCallsResult,
} from './components/contentTypes';
export type { ResourceSlotProps } from './react/parts/resources';
export { partRenderers, extendPartRenderers } from './components/partRenderers';
export { ParallelColumns, ParallelContentRenderer } from './components/Parallel';
export { default as ColumnHeader } from './components/ColumnHeader';
export {
  withFullToolCall,
  PreviewedToolCallPart,
  isPreviewedToolCallPart,
} from './components/parts/hydration';
export type { ParallelColumnsProps, ParallelContentRendererProps } from './components/Parallel';
export type {
  ParallelColumnHeaderProps,
  ColumnBranchOutcome,
  UseColumnBranch,
  ColumnBranch,
} from './components/ColumnHeader';
export { default as Text } from './components/Text';
export { default as Summary } from './components/Summary';
export { default as EmptyText } from './components/EmptyText';
export { default as AgentUpdate } from './components/AgentUpdate';
export { default as CollapsibleText } from './components/CollapsibleText';
export { default as MessageIcon, renderMessageIcon } from './components/icons/MessageIcon';
export { default as AuthorIcon } from './components/icons/Icon';
export { default as ConvoIconURL } from './components/icons/ConvoIconURL';
export { default as MessageEndpointIcon } from './components/icons/MessageEndpointIcon';
export { URLIcon } from './components/icons/URLIcon';
export type { IconProps } from './components/icons/types';
export type { URLIconProps } from './components/icons/URLIcon';
export type { ConvoIconURLProps } from './components/icons/ConvoIconURL';
export {
  MessageBody,
  DisplayMessage,
  UnfinishedMessage,
  renderMessageBody,
} from './components/messages/MessageBody';
export type { DisplayMessageProps } from './components/messages/MessageBody';
export type {
  PartProps,
  ContentPart,
  PartRenderer,
  ToolRenderer,
  AgentToolCall,
  PartRenderers,
  ToolInfoProps,
  ToolInfoMatch,
  ToolInfoMatcher,
  PartRenderProps,
  ToolRenderProps,
  ToolInfo,
} from './components/partTypes';

export {
  AnimatedText,
  createFadePlugin,
  FADE_DURATION_MS,
  FADE_STAGGER_MS,
  FADE_STAGGER_MAX_MS,
  FADE_HYDRATION_THRESHOLD,
} from './components/fade';
export type { FadePlugin } from './components/fade';

/** Composer: the chat input, its controls and the steering queue. */
export { default as BrowserAudio } from './components/composer/Audio';
export type { BrowserAudioProps } from './components/composer/Audio';
export { default as StopButton } from './components/composer/StopButton';
export { default as MentionItem } from './components/composer/MentionItem';
export { default as MentionPopover } from './components/composer/popover/Mention';
export { default as PromptsPopover } from './components/composer/popover/Prompts';
export { default as SkillsPopover } from './components/composer/popover/Skills';
export {
  default as ComposerField,
  ComposerFieldPlaceholder,
} from './components/composer/input/Field';
export { default as ComposerActions } from './components/composer/input/Actions';
export {
  default as ComposerFrame,
  COMPOSER_FOCUS_OWNER_ATTRIBUTE,
} from './components/composer/Frame';
export { default as CommandPopover } from './components/composer/popover/Command';
export { default as ComposerPalette } from './components/composer/Palette';
export type { ComposerPaletteProps } from './components/composer/Palette';
export { default as CollapseChat } from './components/composer/CollapseChat';
export { default as ComposerChip } from './components/composer/bar/Chip';
export { default as ComposerTool } from './components/composer/bar/Tool';
export { default as composerClearance } from './components/composer/clearance';
export { default as SteerReceipt } from './components/composer/steering/Receipt';
export { default as ComposerQueue } from './components/composer/steering/Queue';
export type { QueueProps as ComposerQueueProps } from './components/composer/steering/Queue';
export { submitFromComposer } from './components/composer/submit';
export { STEER_DOT, STEER_ICON, QUEUE_ICON } from './components/composer/steering/identity';
export {
  useQueuedTurnPortal,
  QueuedTurnPortalProvider,
} from './components/composer/steering/QueuedTurnPortal';
export type { ComposerSubmitRoute } from './components/composer/submit';
export type { MentionItemProps } from './components/composer/MentionItem';
export type { MentionPopoverProps } from './components/composer/popover/Mention';
export type { PromptsPopoverProps } from './components/composer/popover/Prompts';
export type { ComposerFieldProps } from './components/composer/input/Field';
export type { ComposerActionsProps } from './components/composer/input/Actions';
export type { ComposerFrameProps } from './components/composer/Frame';
export type { JointRequest } from './components/composer/Joint';
export type {
  SkillsPopoverProps,
  SkillsPopoverNotices,
} from './components/composer/popover/Skills';
export type {
  CommandOption,
  CommandPopoverProps,
  CommandDismissReason,
} from './components/composer/popover/Command';
export type { ChipProps as ComposerChipProps } from './components/composer/bar/Chip';
export type { ToolProps as ComposerToolProps } from './components/composer/bar/Tool';
export type { SteerReceiptState } from './components/composer/steering/Receipt';
export { default as FileUpload } from './components/composer/files/FileUpload';
export { default as RemoveFile } from './components/composer/files/RemoveFile';
export { default as SourceIcon } from './components/composer/files/SourceIcon';
export { default as FilePreview } from './components/composer/files/FilePreview';
export { default as ProgressCircle } from './components/composer/files/ProgressCircle';
export { default as FileContainer } from './components/composer/files/FileContainer';
export { default as FileRow, FileRowWrapper } from './components/composer/files/FileRow';
export type { FileRowProps } from './components/composer/files/FileRow';
export { default as ComposerTray } from './components/composer/Tray';
export type { TrayProps as ComposerTrayProps } from './components/composer/Tray';
export { default as DragDropOverlay } from './components/composer/files/DragDropOverlay';
export { default as PastedTextDialog } from './components/composer/files/PastedTextDialog';
export { getFileType } from './components/composer/files/kinds';
export type { FileKind } from './components/composer/files/kinds';
export type { SubtitleAction } from './components/composer/files/FileContainer';
export type { PastedTextEdit } from './components/composer/files/PastedTextDialog';
export { composerChipClasses } from './components/composer/chip';
export type { ComposerChipClasses } from './components/composer/chip';
export { default as CodeWorkspaceMenu } from './components/composer/Workspace';
export type {
  WorkspaceLocalize,
  WorkspaceMachineQuery,
  CodeWorkspaceMenuProps,
  CodeWorkspaceMenuWorkspace,
} from './components/composer/Workspace';

/** Message list building blocks: rows, headers, sibling navigation and the streaming timer. */
export { default as SubRow } from './components/messages/SubRow';
export { default as SiblingSwitch } from './components/messages/SiblingSwitch';
export { default as SystemEventHeader } from './components/messages/SystemEvent';
export { SystemEventIcon, systemEventHeaderClasses } from './components/messages/SystemEvent';
export { default as Elapsed, ElapsedTimer, shouldShowElapsed } from './components/messages/Elapsed';
export {
  default as HeaderLabel,
  isDocumentId,
  getHeaderModelName,
  getHeaderHoverLabel,
  resolveHeaderHoverLabel,
} from './components/messages/HeaderLabel';
export { messageFooterClasses, revealOnRowHoverClasses } from './components/messages/styles';
export { getRunStepDurationLabels, getElapsedDurationLabels } from './components/messages/duration';
export type { RunStepDurationLabels } from './components/messages/duration';
export { default as MessageFiles } from './components/messages/Files';
export { default as MessageRow } from './components/messages/MessageRow';
export { default as WakeupRow } from './components/messages/WakeupRow';
export { default as Wakeup, renderWakeup } from './components/messages/Wakeup';
export { default as PendingTurn } from './components/messages/PendingTurn';
export type { PendingTurnProps } from './components/messages/PendingTurn';
export { default as PendingSteers } from './components/messages/PendingSteers';
export type { PendingSteersProps } from './components/messages/PendingSteers';
export { default as HeldSend, HeldNotice } from './components/messages/HeldSend';
export { default as PluginNotes } from './components/messages/PluginNotes';
export { default as PluginNotice } from './components/errors/PluginNotice';
export type { PluginNoticeProps } from './components/errors/PluginNotice';
export { default as MessageTimestamp } from './components/messages/MessageTimestamp';
export { getMessageRowWidthClass } from './components/messages/width';
export { isValidTimestamp, getMessageTimestamp } from './components/messages/time';
export type { MessageTimestamp as MessageTimestampParts } from './components/messages/time';
export { default as Fork } from './components/messages/Fork';
export { default as Flyout } from './components/messages/Flyout';
export type { FlyoutProps } from './components/messages/Flyout';
export { default as Feedback } from './components/messages/Feedback';
export { default as MinimalHoverButtons } from './components/messages/MinimalHoverButtons';
export { default as HoverButtons } from './components/messages/HoverButtons';
export { EditorSurface } from './components/messages/Editor';
export type { EditorSurfaceProps } from './components/messages/Editor';
export { default as ContentRow } from './components/messages/ContentRow';
export type { ContentRowProps } from './components/messages/ContentRow';
export { default as MessageFooter } from './components/messages/MessageFooter';
export { default as MessageNav } from './components/messages/MessageNav';
export type { MessageFooterProps } from './components/messages/MessageFooter';
export { getMessageAriaLabel, getHeaderPrefixForScreenReader } from './components/messages/labels';

export { default as PhaseLabel, FOLD_EASING } from './components/parts/PhaseLabel';
export { default as ToolGroupHeader } from './components/parts/group/Header';
export type { ToolGroupHeaderProps } from './components/parts/group/Header';
export { default as ToolGroupBody } from './components/parts/group/Body';
export type { ToolGroupBodyProps } from './components/parts/group/Body';

/** Parts: the leaf components and row classes tool cards share. */
export { default as Stdout } from './components/parts/Stdout';
export { default as BareStatus } from './components/parts/BareStatus';
export { default as AuthorHeader } from './components/parts/AuthorHeader';
export { default as CancelledIcon } from './components/parts/CancelledIcon';
export { default as InProgressCall } from './components/parts/InProgressCall';
export {
  ROW_GLYPH_SLOT,
  PANE_COPY_REVEAL,
  FOLD_GLYPH_CLASS,
  TOOL_ROW_CLASSES,
  FOLD_RAIL_CLASSES,
  FOLD_GLYPH_SELECTOR,
  PROGRESS_TEXT_CONTENT,
  PROGRESS_TEXT_WRAPPER,
  ARTIFACT_ROW_NAV_SPACING,
  NAV_CLEARANCE,
} from './components/parts/rows';
export { default as AskOptions } from './components/parts/AskOptions';
export { default as AskPopover } from './components/composer/ask/Popover';
export type { LiveAsk, AskAnswerView, AskPopoverProps } from './components/composer/ask/Popover';
export { travel } from './components/travel';
export type { AskOption } from './components/parts/AskOptions';
export { default as AutoHeight } from './components/parts/AutoHeight';
export { default as AskUserQuestion } from './components/parts/ask/Question';
export { default as PausedQuestion } from './components/parts/ask/Paused';
export type { PausedQuestionProps } from './components/parts/ask/Paused';
export { default as AskUserQuestions } from './components/parts/ask/Questions';
export { default as AskUserQuestionCall } from './components/parts/ask/Call';
export { default as AnsweredQuestions } from './components/parts/ask/Answers';
export { default as AskUserQuestionProgress } from './components/parts/ask/Progress';
export type { AskCardMode } from './components/parts/ask/Question';
export { default as SkillPills } from './components/parts/SkillPills';
export type { SkillPillsSource } from './components/parts/SkillPills';
export { default as MessageQuotes } from './components/parts/MessageQuotes';
export { default as SteerPart } from './components/parts/SteerPart';
export type { SteerPartProps } from './components/parts/SteerPart';
export {
  default as DiffView,
  diffPreviewText,
  parseUnifiedDiff,
  buildEditPreviewDiff,
} from './components/parts/DiffView';
export type { DiffLine, ParsedDiff, TextEditPreview } from './components/parts/DiffView';

/** Parts: content leaves moved from the app. */
export { default as Container } from './components/parts/Container';
export { default as MemoryInfo } from './components/parts/MemoryInfo';
export { default as DialogImage } from './components/parts/DialogImage';
export { default as Image } from './components/parts/Image';
export { default as CodeAnalyze } from './components/parts/CodeAnalyze';
export { default as ImageGen } from './components/parts/ImageGen';
export type { ImageGenProps } from './components/parts/ImageGen';
export type { CodeAnalyzeProps } from './components/parts/CodeAnalyze';
export { default as CodeBlock } from './components/parts/CodeBlock';
export { default as CodeBar } from './components/parts/CodeBar';
export { default as DownloadButton } from './components/parts/DownloadButton';
export { default as useCopyCode } from './components/parts/useCopyCode';
export { default as useDownloadCode } from './components/parts/useDownloadCode';
export type { CodeBlockProps } from './components/parts/CodeBlock';
export type { CodeBarProps, RunCodeProps } from './components/parts/CodeBar';
export { markdownElements, markdownPreviewElements } from './components/markdown/elements';
export { toFragmentHref, fragmentLinkProps } from './components/markdown/anchor';
export { sandboxUrlTransform } from './components/markdown/url';
export { default as MarkdownBlocks } from './components/markdown/Blocks';
export { default as MarkdownLite } from './components/markdown/Lite';
export { default as MarkdownErrorBoundary } from './components/markdown/Boundary';
export { default as Markdown } from './components/markdown/Markdown';
export {
  BASE_REMARK,
  MATH_REMARK,
  rehypeList,
  replyRemark,
  remarkSupersub,
} from './components/markdown/plugins';
export type { MarkdownProps } from './components/markdown/Markdown';
export type { MarkdownBlocksProps } from './components/markdown/Blocks';
export type { MarkdownLiteProps } from './components/markdown/Lite';
export type { MarkdownErrorBoundaryProps } from './components/markdown/Boundary';
export type { ImageProps } from './components/parts/Image';
export { default as PendingSkillCall } from './components/parts/PendingSkillCall';
export { default as ToolCallLimitNotice } from './components/parts/ToolCallLimitNotice';
export {
  default as ContentFilterNotice,
  isContentFilteredMessage,
  isContentFilterFinishReason,
} from './components/parts/ContentFilterNotice';
export { default as ToolCall } from './components/parts/ToolCall';
export type { ToolCallProps } from './components/parts/ToolCall';
export { default as ProgressText } from './components/parts/ProgressText';
export type { ProgressTextProps } from './components/parts/ProgressText';
export { default as SubagentCall } from './components/parts/SubagentCall';
export type { SubagentCallProps } from './components/parts/SubagentCall';
export { default as ResumeAuthorHeader } from './components/parts/ResumeAuthorHeader';
export { ToolAuthWarning, ToolAuthWarningContext } from './components/parts/auth';
export { ToolPreparation, useToolPreparation } from './components/parts/preparation';
export {
  FailedRevealPill,
  useFailedReveal,
  FailedRevealContext,
  useFailedRevealTrigger,
} from './components/parts/reveal';
export type { FailedReveal } from './components/parts/reveal';
export {
  FoldRail,
  RailGlyph,
  litFoldPath,
  useFoldPath,
  useRailHover,
  revealFoldHeader,
  FoldHeaderContext,
} from './components/parts/rail';
export type { LitRail, RailHover } from './components/parts/rail';
export {
  backgroundTaskNoteKey,
  backgroundTaskNoticeKey,
  backgroundTaskMessageKey,
  backgroundListGuidanceKeys,
} from './components/parts/guidance';
export { default as AttachmentImage } from './components/composer/files/Image';
export { default as ImagePreview } from './components/composer/files/ImagePreview';
export { default as SendButton } from './components/composer/SendButton';
export {
  default as SelectionMenu,
  /** The menu's name while quoting was all it did. */
  default as QuoteButton,
} from './components/composer/selection/Menu';
export type { Excerpt, SelectionMenuProps } from './components/composer/selection/Menu';
export type {
  ReplyField,
  ReplyDictation,
  UseReplyDictation,
} from './components/composer/selection/Reply';
export { default as ComposerHints } from './components/composer/bar/Hints';
export { default as ComposerWaveform } from './components/composer/bar/Waveform';
export {
  default as ComposerEffort,
  leanFor,
  effortRank,
  resolveEffortLabel,
} from './components/composer/bar/Effort';
export { default as ReasoningControl } from './components/composer/bar/Reasoning';
export type { ReasoningControlProps } from './components/composer/bar/Reasoning';
export { default as ThinkingControl } from './components/composer/bar/Thinking';
export type { ThinkingControlProps } from './components/composer/bar/Thinking';
export { default as ContextUsage } from './components/composer/usage/Usage';
export type { UsageProps as ContextUsageProps } from './components/composer/usage/Usage';
export { default as ContextGauge } from './components/composer/usage/Gauge';
export type { GaugeProps as ContextGaugeProps, GaugeTone } from './components/composer/usage/Gauge';
export { default as ContextUsagePopover } from './components/composer/usage/Popover';
export type { UsagePopoverProps as ContextUsagePopoverProps } from './components/composer/usage/Popover';
export { default as CompactAction } from './components/composer/usage/CompactAction';
export type { CompactActionProps } from './components/composer/usage/CompactAction';
export { default as ContextBreakdown } from './components/composer/usage/Breakdown';
export type { BreakdownProps as ContextBreakdownProps } from './components/composer/usage/Breakdown';
export { default as EscalateNowButton } from './components/composer/EscalateNowButton';
export { default as DuringRunSendButton } from './components/composer/DuringRunSendButton';
export { composerHintId } from './components/composer/bar/Hints';
export type {
  ComposerHint,
  ComposerHintKind,
  ComposerHintState,
} from './components/composer/bar/hint';

/** Chat pane: the layout that seats the header, message column and composer band. */
export { default as ChatPane } from './components/pane/ChatPane';
export { getChatPaneView } from './components/pane/view';
export type { ChatPaneProps } from './components/pane/ChatPane';
export type { ChatPaneView, ChatPaneColumn } from './components/pane/view';
export { default as ChatScreen } from './components/pane/Screen';
export { default as ChatStarters } from './components/pane/starters';
export { getChatPaneChrome } from './components/pane/chrome';
export { loadScreenMessages, loadFollowedThread } from './components/pane/load';
export type { FollowedThreadProps } from './components/pane/Followed';
export type {
  ChatScreenProps,
  ChatScreenComposerProps,
  ChatScreenMessagesProps,
  ChatScreenMessagesSlots,
} from './components/pane/Screen';
export type { ChatPaneChrome } from './components/pane/chrome';
export type { ChatStartersProps } from './components/pane/starters';

/** Message list root: the scroll container, mount window and pending tail around the thread. */
export { default as MessagesView } from './components/messages/MessagesView';
export { default as MessagesThread } from './components/messages/thread/Thread';
export type {
  MessagesViewProps,
  MessagesThreadProps,
  MessagesScrollButtonProps,
} from './components/messages/MessagesView';

export { EventSubagentActivityGroup } from './components/subagents/activity';
export { default as ThreadMessage } from './components/messages/thread/Message';
export { default as MessageContent } from './components/messages/MessageContent';
export { default as ContentRender } from './components/messages/ContentRender';
export { default as MessageRender } from './components/messages/MessageRender';
export { default as Message } from './components/messages/Message';
export { default as useMessageActions } from './components/messages/useMessageActions';
export type { TMessageActions, MessageActions } from './components/messages/useMessageActions';
export { default as useMessageHelpers } from './components/messages/useMessageHelpers';
export type { MessageHelpers } from './components/messages/useMessageHelpers';
export { default as useAttachments } from './components/messages/useAttachments';
export { useSearchResultsByTurn } from './components/messages/useSearchResultsByTurn';
export { default as ScrollToBottom } from './components/messages/ScrollToBottom';
export {
  SubagentStatus,
  SubagentActivity,
  getActivityContent,
  SubagentActivityContent,
  SubagentActivityScrollSurface,
} from './components/subagents/transcript';
export { default as SubagentConversation } from './components/subagents/conversation';
export { default as SharedSubagentActivityDialog } from './components/subagents/shared';
export { loadSubagentThreadPanel } from './components/subagents/load';
export { loadSideChatPanel } from './components/side/load';

/** Part helpers moved from the app: copy and action buttons, language icons, expand/collapse. */
export {
  default as useExpandCollapse,
  EXPAND_TRANSITION,
  REDUCED_MOTION_EXPAND_TRANSITION,
} from './components/parts/useExpandCollapse';
export { default as CopyButton } from './components/parts/CopyButton';
export { default as ActionButton } from './components/parts/ActionButton';
export { default as LangIcon, hasLangIcon } from './components/parts/LangIcon';
export {
  default as ToolIcon,
  getToolIconType,
  getMCPServerName,
} from './components/parts/ToolIcon';
export type { ToolIconType, ToolIconProps } from './components/parts/ToolIcon';
export { default as StackedToolIcons } from './components/parts/StackedToolIcons';
export { default as ActivityPhaseGroup } from './components/parts/ActivityPhaseGroup';
export type { ActivityPhaseGroupProps } from './components/parts/ActivityPhaseGroup';
export { default as ToolCallGroup } from './components/parts/ToolCallGroup';
export type {
  ToolCallGroupProps,
  ToolCallGroupExpansionState,
} from './components/parts/ToolCallGroup';
export type { StackedToolIconsProps } from './components/parts/StackedToolIcons';
export { default as FaviconImage, StackedFavicons } from './components/parts/Favicon';
export { default as OutputRenderer } from './components/parts/OutputRenderer';
export type { OutputRendererProps, OutputSegment } from './components/parts/OutputRenderer';
export { default as ToolCallInfo } from './components/parts/ToolCallInfo';
export { default as CommandTime, useCommandClock } from './components/parts/CommandTime';
export { default as CodeWindowHeader } from './components/parts/CodeWindowHeader';
export type { CodeWindowHeaderProps } from './components/parts/CodeWindowHeader';
export { default as MemoryCall } from './components/parts/MemoryCall';
export { default as MemoryArtifacts, hasMemoryArtifacts } from './components/parts/MemoryArtifacts';
export { default as SkillCall } from './components/parts/SkillCall';
export { default as AgentHandoff } from './components/parts/AgentHandoff';
export { default as ReadFileCall, langFromPath } from './components/parts/ReadFileCall';
export { default as FileAuthoringCall } from './components/parts/FileAuthoringCall';
export { default as PtcToolTrace } from './components/parts/PtcToolTrace';
export { default as BashCall } from './components/parts/BashCall';
export { default as BackgroundTaskCard } from './components/parts/BackgroundTaskCard';
export { default as BackgroundTaskCall } from './components/parts/BackgroundTaskCall';
export {
  default as ExecuteCode,
  useParseArgs,
  ERROR_PATTERNS,
} from './components/parts/ExecuteCode';
export {
  default as useLazyHighlight,
  HIGHLIGHT_THROTTLE_MS,
  CodeHighlightThrottleContext,
  normalizeCodeHighlightThrottleMs,
} from './components/parts/useLazyHighlight';
export { default as useToolCallState } from './components/parts/useToolCallState';
export type { ToolCallState, UseToolCallStateInput } from './components/parts/useToolCallState';
export { default as Attachment, AttachmentGroup } from './components/parts/Attachment';
export { default as RetrievalCall } from './components/parts/Retrieval';
export type { RetrievalCallProps } from './components/parts/Retrieval';
export {
  bySalience,
  byEntrySalience,
  displayFilename,
  attachmentSalience,
  isTextAttachment,
  isImageAttachment,
  renderAttachmentKey,
  isInternalSandboxArtifact,
} from './components/parts/attachmentTypes';

/** Tool approval: the shared decision state and the composer's review panel. */
export {
  default as ApprovalProvider,
  ResumeSubmitContext,
  useApprovalContext,
  useAskSubmitStatus,
  useResumeSubmit,
} from './components/approval/context';
export type {
  ResumeSubmitTransport,
  ToolApprovalDecisionDraft,
} from './components/approval/context';
export { default as ToolApproval } from './components/approval/ToolApproval';
export { default as ApprovalCard } from './components/approval/Card';
/** What a tool asks its reader while the call waits, and what the reader answered. */
export { default as ToolInputCard } from './components/parts/input/Card';
export { default as AnsweredInputs } from './components/parts/input/Answers';
export { default as DiffBand } from './components/parts/DiffBand';
export type { ApprovalCardProps } from './components/approval/Card';
export {
  ToolApprovalRequests,
  PendingToolApprovalButton,
  PendingToolApprovalPanel,
} from './components/approval/Review';
export type {
  ApprovalRequestRenderProps,
  ApprovalReviewCopy,
  PendingToolApprovalButtonProps,
  PendingToolApprovalPanelProps,
} from './components/approval/Review';

/** Reasoning, thinking and web search parts, with the source and viewport helpers they share. */
export {
  default as Thinking,
  FloatingThinkingBar,
  ThinkingButton,
  ThinkingContent,
  ThinkingLabel,
} from './components/parts/Thinking';
export {
  default as Reasoning,
  ReasoningCompact,
  ReasoningMarker,
  StreamingThoughtPeek,
} from './components/parts/Reasoning';
export { default as WebSearch, WebSearchCall } from './components/parts/WebSearch';
export type {
  WebSearchProps,
  WebSearchCallProps,
  WebSearchFailedCall,
  WebSearchStackProps,
} from './components/parts/WebSearch';
export {
  collectSources,
  getCleanDomain,
  getSourceDomains,
  getUniqueDomainSources,
} from './components/parts/sources';

export { HiddenAttachmentsContext, useVisibleAttachments } from './components/parts/media';
/** Phase header presentation; hosts retain live activity and fold state. */
export { default as PhaseMarker, PhaseGlyph } from './components/parts/phase/Marker';
export type { PhaseMarkerProps, PhaseGlyphProps } from './components/parts/phase/Marker';
export { default as LivePhaseHeader } from './components/parts/phase/Live';
export type { LivePhaseHeaderProps } from './components/parts/phase/Live';
export {
  getLiveActivity,
  blocksLiveFold,
  getSpanIconNames,
  LIVE_ACTIVITY_THROTTLE_MS,
  LIVE_REASONING_HOLD_MS,
} from './components/parts/phase/activity';
export type { LiveActivity } from './components/parts/phase/activity';
/** Which calls each fold holds, so a reader can open the fold around one call. */
export { recordFold, useFoldParts, foldHolds } from './components/parts/fold';
export { HeaderActionSlotContext } from './components/parts/slot';
export { default as SearchVerticals } from './components/parts/verticals';

export { default as ResourceCarousel } from './components/parts/ResourceCarousel';
export type { ResourceCarouselProps } from './components/parts/ResourceCarousel';
