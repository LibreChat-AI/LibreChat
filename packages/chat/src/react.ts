/** React bindings for the core `Chat`: providers and `useChat`. Populated as the hooks move in. */
export * from './react/chat';
export * from './react/stream';
export * from './react/subagents';
export * from './react/usage';
export * from './react/thread';
export * from './react/recall';
export * from './react/latest';
export { useShared } from './react/shared';
export * from './react/area';
export * from './react/approval';
export {
  ArtifactRevisionsContext,
  MessageContext,
  MessagePartIndex,
  useMessageContext,
} from './react/message';
export {
  useMessagePartsHost,
  createMessagePartsHost,
  MessagePartsHostProvider,
  setDefaultMessagePartsHost,
} from './react/host';
export { parseDraft } from './core/parts/exhibit';
export type {
  ArtifactDraft,
  SavedArtifacts,
  ArtifactWriting,
  LibraryArtifact,
} from './core/parts/exhibit';
export type {
  MessagePartsHost,
  MessagePartsUser,
  MessagePartsToast,
  MessagePartsShare,
  LoadedSkill,
  SkillUndo,
  SkillUndoResult,
  ContentPartsSlotProps,
  MessagePartMessage,
  MessagePartsMarkdownProps,
  MessagePartsImageProps,
  MessagePartsFileLinkProps,
  MessagePartsFilePreviewProps,
  MarkdownCodeBlockProps,
  MarkdownMermaidProps,
  MessagePartsVisualProps,
  MarkdownExtensions,
  MessagePartsUserTextPreferences,
  ExhibitPanel,
  ToolCallChrome,
  ToolCallLocalize,
  SetKeyDialogProps,
  ErrorActionsProps,
  AgentBuilderAccess,
  MessagePartsBalanceDisplay,
} from './react/host';
export type { ToolLabel } from './core/parts/toolLabels';
export { emptyToolCallChrome } from './react/host';
export {
  useOnline,
  useErrorEndpoint,
  useBalanceDisplay,
  useAgentBuilderAccess,
} from './react/errors';
export {
  clearSteerState,
  resetSteerFamilies,
  escalatingSteerFamily,
  pendingSteersByConvoId,
  liveAppliedSteerFamily,
  liveAppliedSteerIdsAtom,
  appliedSteerIdsByConvoId,
  revealedQueuedTurnFamily,
  acceptedSteerClientIdsByConvoId,
  pendingSteerCancelClientIdsFamily,
  activeGenerationCreatedAtByConvoId,
  activeGenerationProtocolVersionByConvoId,
} from './react/steer/atoms';
export type { RevealedQueuedTurn } from './react/steer/atoms';
export { useCompactionPhase, recordCompactionAtom } from './react/stream/compaction';
export {
  runEndByIndex,
  clearQueueState,
  resetQueueFamilies,
  detachFirstQueue,
  settleFirstQueue,
  requestDetachedResume,
  isDetachedRunManual,
  parkDetachedRunEnd,
  settleDetachedRun,
  clearSupersededRunMarkers,
  detachedRunByConvoId,
  drainAfterAbortByIndex,
  pendingRunEndByConvoId,
  stopRequestedByConvoId,
  queuedMessagesByConvoId,
  settledQueuedTurnReceiptsByConvoId,
  pendingQueuedTurnEnqueueIdsByConvoId,
} from './react/steer/queue';
export { recoveryDispositionsFamily } from './react/steer/recovery';
export {
  heldSendFamily,
  clearHeldSends,
  returnedDraftFamily,
  parkInterruptedDraft,
} from './react/held';
export { ComposerRestoreProvider, useComposerRestoreHost } from './react/steer/restore';
export type {
  RewakeDrain,
  SubmitComposer,
  RestoreToComposer,
  ComposerRestoreHost,
} from './react/steer/restore';
export {
  getReasoningStateKey,
  replyDraftsByConvoId,
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
  pendingManualSkillsByConvoId,
  pendingComposerTextByConvoId,
  clearPendingComposerContext,
  pendingReasoningOverrideFamily,
  clearPendingReasoningOverrides,
} from './react/composer';
export {
  stagePassage,
  countPassages,
  canStagePassage,
  replyTargetByConvoId,
} from './react/replies';
export type { Anchor, ReplyTarget, StageOutcome } from './react/replies';
export {
  submissionByIndex,
  clearSubmissions,
  useSubmission,
  useClearSubmissions,
  isSubmittingFamily,
  anySubmittingAtom,
  resetSubmitting,
  useIsSubmitting,
} from './react/submission';
export type { PaneIndex, SubmissionAtom } from './react/submission';
export {
  submissionStartFamily,
  showStopButtonByIndex,
  abortScrollFamily,
  launchedConversationFamily,
  sentMessageFamily,
} from './react/generation';
export { SteerHostProvider, useOptionalSteerHost, useSteerHost } from './react/steer/host';
export type {
  SteerHost,
  SteerPane,
  SteerSettings,
  QueuedTurnCache,
  QueuedTurnSnapshot,
  SteerMessageKey,
  SteerNotification,
  SteerRequestCallbacks,
} from './react/steer/host';
export { presetFamily, filesFamily, optionSettingsFamily } from './react/pane';
export type { PaneOptionSettings } from './react/pane';
export { default as useSteering } from './react/steering/useSteering';
export type { SteeringControls, UseSteeringParams } from './react/steering/useSteering';
export type { ComposerFile, ComposerFileSetter } from './react/steering/types';
export {
  default as useSteerCancel,
  useSteerRehome,
  useSteerReclaim,
  useSteerMoveToQueue,
} from './react/steering/useSteerCancel';
export type {
  SteerRehomeOptions,
  SteerCancelOutcome,
  SteerRehomeTarget,
} from './react/steering/useSteerCancel';
export { default as useSteerConvert } from './react/steering/useSteerConvert';
export type { ConvertibleSteer, SteerConvertOptions } from './react/steering/useSteerConvert';
export { default as useSteerEscalate } from './react/steering/useSteerEscalate';
export type { EscalateTarget } from './react/steering/useSteerEscalate';
export { resolveAcknowledgedSteer } from './react/steering/chips';
export { default as useQueueDrain } from './react/steering/useQueueDrain';
export { default as useSteerRecovery } from './react/steering/useSteerRecovery';
export type { SteerRecoveryActions } from './react/steering/useSteerRecovery';
export {
  default as useQueuedTurnReveal,
  hasRevealSuccessor,
  shouldRollbackReveal,
  buildRevealedMessage,
} from './react/steering/useQueuedTurnReveal';
export { useCoreChat } from './react/core';
export { useFollowChat } from './react/follow';
export type {
  FollowedChat,
  FollowedRunEnd,
  FollowChatOptions,
  FollowedGeneration,
} from './react/follow';
export { useFollowedContract } from './react/chat/followed';
export type { FollowedContractOptions } from './react/chat/followed';
export { useDrivenContract } from './react/chat/driven';
export type { DrivenContractOptions } from './react/chat/driven';
export {
  sideChatAtom,
  sideChatDraftTakenAtom,
  SIDE_CHAT_PANE,
  sideChatBesideAtom,
  sideChatRequestAtom,
  sideChatAvailableAtom,
} from './react/side/state';
export { requestSideChat } from './react/side/request';
export type { SideChatRequest } from './react/side/request';
export type { SideChatBeside } from './react/side/state';
export type { SideChat } from './react/side/state';
export { useSideChatHost, SideChatHostProvider } from './react/side/host';
export type { SideChatHost, SideChatOptions, SideChatSurfaceProps } from './react/side/host';
export { useSnapshot } from './react/snapshot';
export { ReactQueryChatState } from './react/state';
export type { Subscribe, SnapshotOptions } from './react/snapshot';
export type { UseCoreChatOptions, CoreChatHelpers } from './react/core';
export type { ReactQueryChatStateOptions } from './react/state';
export { composerLiftFamily } from './react/lift';
export { showSkillsPopoverFamily } from './react/skills';
export { useComposerOverlay, composerOverlayCountFamily } from './react/overlay';
export { default as useTimeTick } from './react/tick';
export { default as useGenerationsByLatest } from './react/messages/generations';
export type { Generations, TUseGenerations } from './react/messages/generations';
export { default as useConversationSeen } from './react/messages/useConversationSeen';
export {
  reconcileMessageContentLayout,
  getRenderedContentMaxScrollTop,
  scheduleMessageContentLayoutReconcile,
} from './react/messages/messageLayout';
export {
  useMessagesHost,
  createMessagesHost,
  MessagesHostProvider,
  PlaygroundGapProvider,
  PlaygroundEditingContext,
  setDefaultMessagesHost,
  setDefaultMessageIcon,
  MessageIconSlot,
} from './react/messages/host';
export type {
  LiveAnswer,
  ForkEvents,
  MessageCopy,
  MessagesHost,
  MarkdownVariant,
  MessageCopyInput,
  MessageFeedbackWrite,
  RatingAccept,
  MessageFeedbackEvents,
  ForkPreferences,
  ForkConversation,
  ActivitySlotProps,
  ReportNearBottom,
  SeenReply,
  ReplyProofSource,
  ConversationSeenSource,
  MessageIconData,
  MessageIconProps,
  MessageAudioProps,
  MessageUsageProps,
  MessageAudioButtonProps,
  MessageSlotProps,
  WakeupSlotProps,
  EventNoticeSlotProps,
  ScheduleNoticeSlotProps,
  EventSubscriptionSlotProps,
  MessageBodySlotProps,
} from './react/messages/host';
export { default as useStreamedAttachments } from './react/messages/useStreamedAttachments';
export { default as useClipboardCopy } from './react/messages/clipboard';
export type { ClipboardFormat } from './react/messages/clipboard';
export { default as useMessageProcess } from './react/messages/useMessageProcess';
export type { MessageProcess } from './react/messages/useMessageProcess';
export { default as useContentMetadata } from './react/messages/useContentMetadata';
export type { ContentMetadataResult } from './react/messages/useContentMetadata';
export { default as useMemoizedChatContext } from './react/messages/useMemoizedChatContext';
export type { MemoizedChatContext } from './react/messages/useMemoizedChatContext';
export type {
  TMessageChatContext,
  TMessageProps,
  ThreadMessageProps,
} from './react/messages/types';
export {
  areMessageFilesEqual,
  areMessageFieldsEqual,
  isSameTailRelation,
  areMessageRowPropsEqual,
} from './react/messages/equal';
export { AuthorContext, useAuthorContext } from './react/messages/author';
export type { TMessageAuthor } from './react/messages/author';
export { ErrorSourceProvider, useErrorSource } from './react/messages/error';
export type { ErrorSource } from './react/messages/error';
export { MessageSurfaceContext } from './react/messages/surface';
export {
  MessagesViewContext,
  MessagesViewProvider,
  useMessagesSubmission,
  useMessagesOperations,
  useMessagesViewContext,
  useMessagesIsSubmitting,
  useMessagesConversation,
  MessagesOperationsContext,
  MessagesSubmittingContext,
  useIsMessagesViewReadOnly,
  useOptionalMessagesOperations,
  useOptionalMessagesConversation,
} from './react/messages/view';
export { PartsPreviewContext, useIsPartsPreview } from './react/parts/preview';
export type {
  MessagesEditing,
  MessagesOperations,
  MessagesSubmission,
  MessagesConversation,
  MessagesViewContextValue,
} from './react/messages/view';
export type { MessageSurface } from './react/messages/surface';
export {
  GeneratedToolLabelContext,
  RecoveredContext,
  SoleToolContext,
  LoneGroupContext,
  useToolExpansion,
  useToolAutoExpand,
  useToolDisclosure,
  reasoningDisclosure,
  ToolDisclosureContext,
  useToolContentPending,
  useToolContentRequest,
  useReasoningDisclosure,
  ToolContentQueryContext,
  ToolDisclosureKeyContext,
  ToolContentPendingContext,
  ToolContentRequestContext,
  toolPanelSpacingClassName,
  ReasoningDisclosureContext,
} from './react/parts/disclosure';
export { usePanelChoice, usePanelState } from './react/parts/panel';
export { ReplyMemoriesProvider } from './react/parts/memory';
export type {
  ToolDisclosures,
  ToolContentQuery,
  ReasoningDisclosures,
} from './react/parts/disclosure';
export { boundIntentLabel, getToolCallIntent, useToolCallIntent } from './react/parts/intent';
export { default as useFollowScroll } from './react/parts/useFollowScroll';
export {
  needsRehype,
  toRehypePlugins,
  PROMPT_HIGHLIGHT,
  DETECT_HIGHLIGHT,
  useRehypeModules,
  MESSAGE_HIGHLIGHT,
  loadRehypeModules,
  getLoadedRehypeModules,
} from './react/parts/rehype';
export type { RehypeModules, RehypePlugins, HighlightOptions } from './react/parts/rehype';
export { LazyImportProvider, useLazyImport } from './react/lazy';
export { CodeBlockContext, CodeBlockProvider, useCodeBlockContext } from './react/parts/codeIndex';
export type { CodeBlockIndex } from './react/parts/codeIndex';
export { ArtifactContext, ArtifactProvider, useArtifactContext } from './react/parts/artifactIndex';
export type { ArtifactIndex } from './react/parts/artifactIndex';
export {
  MediaContext,
  useMediaContext,
  ConversationFilesContext,
  ConversationFilesProvider,
} from './react/parts/media';
export { SearchContext, useSearchContext } from './react/parts/search';
export { AppSuppressionContext } from './react/parts/apps';
export type { SearchResults } from './react/parts/search';
export type { MediaSources } from './react/parts/media';
export type { LazyImport } from './react/lazy';
export { default as useRowHandoff } from './react/parts/handoff';
export {
  askAnswerTextAtom,
  useAskAnswerHost,
  useLiveAskPauses,
  useDrawnAskPauses,
  askSubmitStatusAtom,
  askAnswerCheckedAtom,
  LiveAskPausesContext,
  AskAnswerHostProvider,
  askAnswerSelectionAtom,
  expandedAskActionsAtom,
  releasedComposerTextAtom,
} from './react/parts/ask';
export {
  approvalTextAtom,
  takePauseCardText,
  bindPauseCardText,
  lateTextAtom,
  fieldAnswerAtom,
} from './react/parts/unsent';
export {
  default as useAskQuestionsForm,
  askQuestionsFormFamily,
} from './react/parts/questionsForm';
export type { AskQuestionsForm } from './react/parts/questionsForm';
export type {
  LiveAskPauses,
  AskAnswerStatus,
  AskAnswerSubmit,
  ReleasedComposerStash,
} from './react/parts/ask';
export { default as useComposerItems } from './react/items';
export type { ComposerItem, ComposerItemKind } from './react/items';
export { useFilesHost, FilesHostProvider } from './react/files';
export type {
  FilesHost,
  FileDeleteScope,
  FileMapSetter,
  KnownFilesQuery,
  AttachmentPreview,
  AttachmentArtifact,
  AttachmentDownloadTarget,
} from './react/files';
export { default as useReducedMotion } from './react/motion';
export { default as useElementSize, useElementSizeSelect } from './react/size';
export { default as useAudioLevels, frameLevel } from './react/levels';
export { default as useInitPopoverInput } from './react/popover';
export { useComposerHost, ComposerHostProvider } from './react/input';
export type {
  ComposerHost,
  CommandListRow,
  CommandListProps,
  ComposerShortcutAction,
} from './react/input';
export { emptyPaletteSources } from './react/palette';
export type {
  PaletteSection,
  PaletteModeView,
  PaletteEntryView,
  PalettePinView,
  PaletteAttachView,
  PaletteListProps,
  PaletteListHandle,
  PaletteSources,
  PaletteSourcesInput,
  PaletteStatusView,
  PaletteCatalogSection,
} from './react/palette';
export {
  RowMountProvider,
  useProgressiveRowMount,
  finishProgressiveRowMounts,
  completeProgressiveRowMounts,
} from './react/messages/useProgressiveRowMount';
export type { RowMountWindow } from './react/messages/useProgressiveRowMount';
export { reachRow, revealOffscreenRows } from './react/messages/offscreen';
export {
  default as useScrollbarGutter,
  useScrollbarGutterSeed,
  SCROLLBAR_GUTTER_PROPERTY,
} from './react/messages/useScrollbarGutter';

/** Part disclosure and layout helpers moved from the app. */
export { default as useProgress } from './react/parts/useProgress';
export { default as useThrottledValue } from './react/parts/useThrottledValue';
export { default as useLazyCollapseBody } from './react/parts/useLazyCollapseBody';
export { phaseReceipts } from './react/stream/receipt';
