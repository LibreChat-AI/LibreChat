/**
 * Open Responses API Module
 *
 * Exports for the Open Responses API implementation.
 * @see https://openresponses.org/specification
 */

export {
  ResponsePersistenceError,
  selectResponseHistory,
  selectStoredResponse,
  buildResponseInputChain,
  projectResponseMessage,
  resolveResponseContinuation,
} from './persistence';
export { createResponseReasoning, ResponseReasoningError } from './reasoning';
export { prepareResponseReasoningPrompt, handleResponseReasoningFailure } from './prompt';
export { restoreResponseToolSchemas } from './schemaInput';
export { createRunAdmission, admitResponsesOutputProtection } from './admission';
export { createBackgroundResponseService } from './background';
export { createBackgroundResponsesHost } from './host';
export { createInteractiveResponsesHost } from './interactive';
export { createResponseExecutionRuntime } from './runtime';
export { createStoredToolContinuation, formatResponseMessages } from './continuation';
export { bindStoredClientResults } from './foreground';
export { createResponseDecisionSubmission } from './decision';
export { createResponseResumeValidation, createResponseResumeAdmission } from './resume';
export { createBackgroundResponseAuthority, createKeyAuthority } from './authority';
export type {
  ResponseDecisionDependencies,
  ResponseDecisionResult,
  ResponseDecisionSubmission,
} from './decision';
export { pauseResponseForReview, type ResponsePauseDependencies } from './pause';
export { createBackgroundResponseQueue, backgroundResponseDeliveryKey } from './queue';
export {
  createBackgroundResponseWorkerAuth,
  mintBackgroundResponseWorkerToken,
  mintResponseResumeWorkerToken,
} from './worker';
export type { BackgroundResponseDependencies, BackgroundResponseResult } from './background';

export {
  createResponseAccountingCollector,
  createResponseAccountingSnapshot,
  captureResponseAccountingUsage,
  createApplicationBillingQuote,
  buildCollectedResponseAccounting,
  buildPersistedResponseAccounting,
} from './accounting';
export type {
  AccountingQuote,
  AccountingCollectorOptions,
  AccountingInvocationIdentity,
  CollectedResponseAccountingUsage,
} from './accounting';
export type {
  AccountingBasis,
  AccountingModelSource,
  ResponseAccountingCall,
  ResponseAccounting,
} from './types';

// Types
export type {
  // Enums
  ItemStatus,
  ResponseStatus,
  MessageRole,
  ToolChoiceValue,
  TruncationValue,
  ServiceTier,
  ReasoningEffort,
  ReasoningSummary,
  // Input content
  InputTextContent,
  InputImageContent,
  InputFileContent,
  InputContent,
  // Output content
  LogProb,
  TopLogProb,
  OutputTextContent,
  RefusalContent,
  ModelContent,
  // Annotations
  UrlCitationAnnotation,
  FileCitationAnnotation,
  Annotation,
  // Reasoning content
  ReasoningTextContent,
  SummaryTextContent,
  ReasoningContent,
  // Input items
  SystemMessageItemParam,
  DeveloperMessageItemParam,
  UserMessageItemParam,
  AssistantMessageItemParam,
  FunctionCallItemParam,
  FunctionCallOutputItemParam,
  ReasoningItemParam,
  ItemReferenceParam,
  InputItem,
  // Output items
  MessageItem,
  FunctionCallItem,
  FunctionCallOutputItem,
  ReasoningItem,
  OutputItem,
  // Tools
  FunctionTool,
  HostedTool,
  Tool,
  FunctionToolChoice,
  ToolChoice,
  // Request
  ReasoningConfig,
  TextConfig,
  StreamOptions,
  Metadata,
  ResponseRequest,
  // Response field types
  TextField,
  // Response
  InputTokensDetails,
  OutputTokensDetails,
  Usage,
  IncompleteDetails,
  ResponseError,
  Response,
  // Streaming events
  BaseEvent,
  ResponseCreatedEvent,
  ResponseInProgressEvent,
  ResponseCompletedEvent,
  ResponseFailedEvent,
  ResponseIncompleteEvent,
  OutputItemAddedEvent,
  OutputItemDoneEvent,
  ContentPartAddedEvent,
  ContentPartDoneEvent,
  OutputTextDeltaEvent,
  OutputTextDoneEvent,
  RefusalDeltaEvent,
  RefusalDoneEvent,
  FunctionCallArgumentsDeltaEvent,
  FunctionCallArgumentsDoneEvent,
  ReasoningDeltaEvent,
  ReasoningDoneEvent,
  ErrorEvent,
  ResponseEvent,
  // LibreChat extensions
  LibreChatAttachmentContent,
  LibreChatAttachmentEvent,
  // Internal
  ResponseContext,
  RequestValidationResult,
} from './types';

// Handlers
export {
  // Tracker
  createResponseTracker,
  type ResponseTracker,
  // SSE
  writeEvent,
  writeDone,
  // Response building
  buildResponse,
  // Item builders
  generateItemId,
  createMessageItem,
  createFunctionCallItem,
  createFunctionCallOutputItem,
  createReasoningItem,
  createOutputTextContent,
  createReasoningTextContent,
  // Stream config
  type StreamHandlerConfig,
  // Response events
  emitResponseCreated,
  emitResponseInProgress,
  emitResponseCompleted,
  // Message events
  emitMessageItemAdded,
  emitMessageItemDone,
  emitTextContentPartAdded,
  emitOutputTextDelta,
  emitOutputTextDone,
  emitTextContentPartDone,
  // Function call events
  emitFunctionCallItemAdded,
  emitFunctionCallArgumentsDelta,
  emitFunctionCallArgumentsDone,
  emitFunctionCallItemDone,
  emitFunctionCallOutputItem,
  // Reasoning events
  emitReasoningItemAdded,
  emitReasoningContentPartAdded,
  emitReasoningDelta,
  emitReasoningDone,
  emitReasoningContentPartDone,
  emitReasoningItemDone,
  // Error events
  emitResponseFailed,
  // LibreChat extension events
  emitAttachment,
  toAttachmentData,
  writeAttachmentEvent,
  type AttachmentData,
} from './handlers';

// Service
export {
  // Validation
  validateResponseRequest,
  isValidationFailure,
  // Input conversion
  convertInputToMessages,
  extractResponseInputFileContent,
  type InternalMessage,
  // Error response
  sendResponsesErrorResponse,
  // Context
  generateResponseId,
  createResponseContext,
  // Streaming setup
  setupStreamingResponse,
  // Event handlers
  createResponsesEventHandlers,
  // Non-streaming
  createResponseAggregator,
  buildAggregatedResponse,
  buildResponsesUsage,
  createAggregatorEventHandlers,
  type ResponseAggregator,
} from './service';

// Client-side tool execution
export { createClientToolHandoff, type ClientToolHandoff } from './clientTools';

export * from './foreground';
export { createResponseTurn, stageResponseTurn } from './turn';
export * from './stored';
export type { ResponseCompletion, ResponseCompletionRecord } from './completion';
