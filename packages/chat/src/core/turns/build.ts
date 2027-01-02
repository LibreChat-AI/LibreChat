import { v4 } from 'uuid';
import {
  Constants,
  EModelEndpoint,
  getEndpointField,
  getDefaultParamsEndpoint,
  isAgentsEndpoint,
  parseCompactConvo,
  replaceSpecialVars,
  withoutFilePlaces,
} from 'librechat-data-provider';
import type {
  TUser,
  TMessage,
  TModelSpec,
  TSubmission,
  TConversation,
  TEphemeralAgent,
  TEndpointOption,
  TEndpointsConfig,
  EndpointSchemaKey,
} from 'librechat-data-provider';
import type { TAskProps, TOptions } from './types';
import type { ExtendedFile } from '../files';
import {
  getAppendParentMessageId,
  getRegenerateTargetResponseMessage,
  getRegenerateSubmissionMessages,
  getPreliminaryRegenerateResponseMessageId,
} from '../regenerate';
import { createDualMessageContent, withEditedPart } from '../content';
import { partitionComposerFiles } from '../files';

/**
 * Prompt prefix as sent in the request payload. With `stableContext` the Agents route
 * receives the template and resolves it against the conversation start, so the text is
 * the same on every turn; otherwise the browser resolves it.
 */
export function resolvePayloadPromptPrefix({
  promptPrefix,
  user,
  stableContext,
}: {
  promptPrefix: string;
  user?: TUser | null;
  stableContext?: boolean;
}): string {
  if (stableContext === true) {
    return promptPrefix;
  }
  return replaceSpecialVars({ text: promptPrefix, user });
}

/** What `ask` hands the turn builder once it has decided the send may go ahead. */
export type BuildTurnInput = {
  text: string;
  params: TAskProps;
  options: TOptions;
  /** Resolved by the caller: the explicit id, else the conversation's, else `null`. */
  conversationId: string | null;
  conversation: TConversation | null | undefined;
  latestMessage: TMessage | null;
  cachedMessages?: TMessage[];
  files?: Map<string, ExtendedFile>;
  /** Whether the host supplied a composer file setter, so consumed files can be cleared. */
  canClearFiles: boolean;
  /** The project the route scopes a new chat to; only read when the send starts one. */
  routeProjectId: string | null;
  endpointsConfig?: TEndpointsConfig;
  modelSpecs?: TModelSpec[];
  user?: TUser;
  isTemporary: boolean;
  ephemeralAgent: TEphemeralAgent | null;
  getSender: (endpointOption: TEndpointOption) => string;
  userKey: string | undefined;
  manualSkills: string[];
  quotes: string[];
  reasoningOverride: TMessage['reasoningOverride'];
  code: {
    approvalMode: TSubmission['codeApprovalMode'];
    latestApprovalMode?: TConversation['codeApprovalMode'];
    environmentMode: TSubmission['codeEnvironmentMode'];
    workspaces: TSubmission['codeWorkspaces'];
  };
};

/** Composer files the turn consumed, for the caller to mark as submitted and clear. */
export type TurnFileEffects = {
  submittedFileIds: (string | undefined)[];
  clearComposer: boolean;
  canceledUploadIds?: string[];
  replacedFileIds?: string[];
};

export type BuiltTurn = {
  submission: TSubmission;
  currentMsg: TMessage;
  initialResponse: TMessage;
  submissionMessages: TMessage[];
  /** Present for Continue: keeps the cut-off reply on screen until the new stream begins. */
  continuedMessages?: TMessage[];
  /** `null` for a new chat: the server assigns the id. */
  conversationId: string | null;
  regenerateShaped: boolean;
  isEditOrContinue: boolean;
  /** Set when the send starts from the new-chat route, which the caller navigates to. */
  newChatPath?: string;
  fileEffects?: TurnFileEffects;
  /** Whether the host should mark the chat as submitting now. */
  startsSubmitting: boolean;
};

/**
 * The list a built turn shows from the moment it is asked for: Regenerate and Edit replace the
 * target reply with `initialResponse` and drop its descendants, while Continue keeps the cut-off
 * reply visible until the server streams its replacement. A fresh turn adds its user message too.
 */
export const shownTurnMessages = ({
  currentMsg,
  initialResponse,
  regenerateShaped,
  submissionMessages,
  continuedMessages,
}: BuiltTurn): TMessage[] => {
  if (continuedMessages) {
    return continuedMessages;
  }
  return regenerateShaped
    ? [...submissionMessages, initialResponse]
    : [...submissionMessages, currentMsg, initialResponse];
};

/**
 * Builds the turn `ask` submits: the optimistic user message and response placeholder, the
 * message list to render, and the `TSubmission` the stream starts from. Reads nothing from the
 * app and writes nothing; the caller applies the navigation, composer-file and state effects the
 * result names.
 */
export function buildTurn({
  text,
  params,
  options,
  conversation,
  latestMessage,
  cachedMessages,
  files,
  canClearFiles,
  routeProjectId,
  endpointsConfig,
  modelSpecs,
  user,
  isTemporary,
  ephemeralAgent,
  getSender,
  userKey,
  manualSkills,
  quotes,
  reasoningOverride,
  code,
  conversationId: resolvedConversationId,
}: BuildTurnInput): BuiltTurn {
  const { overrideConvoId, overrideUserMessageId, messageId = null } = params;
  let parentMessageId = params.parentMessageId ?? null;
  let conversationId = resolvedConversationId;
  const {
    editedContent = null,
    editedMessageId = null,
    isRegenerate = false,
    isContinued = false,
    isEdited = false,
    compact = false,
    overrideMessages,
    overrideFiles,
    targetResponseMessageId,
    addedConvo,
    overrideClientRequestId,
    overrideRecoverySteerId,
    overrideExpectedPredecessorCreatedAt,
    overrideQueuedMessageOrigin,
    overrideImageEdit,
    sendUnchecked,
    editOf,
  } = options;
  const regenerateShaped = isRegenerate || compact;
  const isEditOrContinue = isEdited || isContinued;
  const endpoint = conversation?.endpoint;
  const endpointType = getEndpointField(endpointsConfig, endpoint, 'type');
  const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, endpoint);
  const { latestApprovalMode: latestCodeApprovalMode } = code;
  const { approvalMode: codeApprovalMode, environmentMode: codeEnvironmentMode } = code;
  const codeWorkspaces = code.workspaces;

  let currentMessages: TMessage[] = overrideMessages ?? cachedMessages ?? [];

  if (conversation?.promptPrefix) {
    conversation.promptPrefix = resolvePayloadPromptPrefix({
      promptPrefix: conversation.promptPrefix,
      user,
      stableContext: endpointsConfig?.[EModelEndpoint.agents]?.stableContext,
    });
  }

  const chatProjectId =
    conversationId === Constants.NEW_CONVO ? routeProjectId : (conversation?.chatProjectId ?? null);
  const conversationForPayload =
    chatProjectId != null ? { ...(conversation ?? {}), chatProjectId } : (conversation ?? {});

  // construct the query message
  // this is not a real messageId, it is used as placeholder before real messageId returned
  const intermediateId = overrideUserMessageId ?? v4();
  /** Stable idempotency key for this submission: fresh per `ask()` (so regenerate differs)
   *  but reused across the client's start-generation network retries, letting the server
   *  dedup a retried request instead of starting a second billed generation. */
  const clientRequestId = overrideClientRequestId ?? v4();
  if (parentMessageId == null) {
    parentMessageId = getAppendParentMessageId({ latestMessage, currentMessages });
  }

  let newChatPath: string | undefined;
  if (conversationId == Constants.NEW_CONVO) {
    parentMessageId = Constants.NO_PARENT;
    currentMessages = [];
    conversationId = null;
    const projectSearch = chatProjectId ? `?projectId=${encodeURIComponent(chatProjectId)}` : '';
    newChatPath = `/c/new${projectSearch}`;
  }

  const targetParentMessageId = regenerateShaped ? messageId : latestMessage?.parentMessageId;
  /**
   * If the user regenerated or resubmitted the message, the current parent is technically
   * the latest user message, which is passed into `ask`; otherwise, we can rely on the
   * latestMessage to find the parent.
   */
  const targetParentMessage = currentMessages.find(
    (msg) => msg.messageId === targetParentMessageId,
  );
  const targetResponseMessage = isRegenerate
    ? getRegenerateTargetResponseMessage({
        messages: currentMessages,
        parentMessageId: messageId,
        targetResponseMessageId,
        latestMessage,
      })
    : null;

  const iconURL = conversation?.iconURL;

  /** This becomes part of the `endpointOption` */
  const convo = parseCompactConvo({
    endpoint: endpoint as EndpointSchemaKey,
    endpointType: endpointType as EndpointSchemaKey,
    conversation: conversationForPayload,
    defaultParamsEndpoint,
  });

  const { modelDisplayLabel } = endpointsConfig?.[endpoint ?? ''] ?? {};
  const endpointOption = Object.assign(
    {
      endpoint,
      endpointType,
      overrideConvoId,
      /** Every endpoint the agents route serves keeps the user message id the
       *  client anchors its queue on. */
      overrideUserMessageId:
        overrideUserMessageId ??
        (endpoint != null && !regenerateShaped && !isContinued
          ? `${intermediateId}${Constants.COMMON_DIVIDER}0`
          : undefined),
    },
    convo,
    chatProjectId ? { chatProjectId } : {},
  ) as TEndpointOption;
  if (endpoint !== EModelEndpoint.agents) {
    endpointOption.key = userKey;
    endpointOption.modelDisplayLabel = modelDisplayLabel;
  } else {
    endpointOption.key = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  }
  const responseSender = getSender({ model: conversation?.model, ...endpointOption });

  /** A prompt sent again takes its area along, whichever control sent it. The server keeps to the
   *  copy it saved; a prompt whose first send failed before that has no other. */
  const imageEdit =
    overrideImageEdit ?? (isRegenerate ? targetParentMessage?.imageEdit : undefined);

  const currentMsg: TMessage = {
    text,
    sender: 'User',
    clientTimestamp: new Date().toLocaleString('sv').replace(' ', 'T'),
    isCreatedByUser: true,
    parentMessageId,
    conversationId,
    /** A compaction's "user message" is the leaf itself, so an error lands under it. */
    messageId:
      (isContinued || compact) && messageId != null && messageId ? messageId : intermediateId,
    error: false,
    /**
     * UI-only metadata. Survives reload because the backend persists the
     * field on the message schema, and `SkillPills` reads straight
     * off the message so there's no Recoil state to clean up. Runtime
     * skill resolution reads the top-level `manualSkills` payload field.
     */
    manualSkills: manualSkills.length > 0 ? manualSkills : undefined,
    /**
     * Quoted excerpts the user referenced this turn. Persisted on the
     * message (backend echoes it back on `req.body.quotes`) so `MessageQuotes`
     * renders the references on the user bubble after reload. The backend
     * also merges these into the model-facing user text at request time.
     */
    quotes: quotes.length > 0 ? quotes : undefined,
    reasoningOverride,
    ...(imageEdit != null && { imageEdit }),
  };

  /** The leaf's files already sit in history; a compaction re-attaches nothing. */
  const submissionFiles = compact ? undefined : (overrideFiles ?? targetParentMessage?.files);
  const reuseFiles =
    (isRegenerate || (overrideFiles != null && overrideFiles.length)) &&
    submissionFiles &&
    submissionFiles.length > 0;

  let fileEffects: TurnFileEffects | undefined;
  if (canClearFiles && reuseFiles === true) {
    const refs = submissionFiles.map(({ pdfGaps: _gaps, ...file }) => file);
    /** Only a message sent again as it is still has the content that the places point into. */
    currentMsg.files = isRegenerate ? refs : withoutFilePlaces(refs);
    if (isRegenerate && targetParentMessage?.files?.some((file) => file.pdfGaps)) {
      const parent = { ...targetParentMessage, files: refs };
      currentMessages = currentMessages.map((m) => (m === targetParentMessage ? parent : m));
    }
    /** Queued override files were consumed just like composer files, so mark their identities
     * as submitted before later draft cleanup can classify the restored paste as unsent. */
    const submittedFileIds: (string | undefined)[] = [];
    for (const file of submissionFiles) {
      submittedFileIds.push(file.file_id, file.temp_file_id);
    }
    // Caller-supplied overrideFiles were consumed elsewhere (queued
    // during-run messages take theirs out of the composer at queue time);
    // clearing here would eat attachments staged for the user's NEXT send.
    fileEffects = { submittedFileIds, clearComposer: false };
  } else if (
    !regenerateShaped &&
    !isEditOrContinue &&
    canClearFiles &&
    files &&
    files.size > 0 &&
    overrideFiles == null
  ) {
    /** A compaction attaches nothing and must not consume files the user
     *  staged in the composer for their next message. */
    // `overrideFiles` (even empty) is authoritative for the submission:
    // auto-drained queued messages must never vacuum up attachments the
    // user has staged in the composer for their NEXT message.
    const {
      text: mergedText,
      files: refs,
      submittedFileIds,
      canceledUploadIds,
      replacedFileIds,
    } = partitionComposerFiles(currentMsg.text, files);
    currentMsg.text = mergedText;
    currentMsg.files = refs;
    fileEffects = {
      submittedFileIds,
      clearComposer: true,
      ...(canceledUploadIds.length > 0 && { canceledUploadIds }),
      ...(replacedFileIds.length > 0 && { replacedFileIds }),
    };
  }

  const responseMessageId =
    editedMessageId ??
    (isRegenerate
      ? getPreliminaryRegenerateResponseMessageId(
          targetResponseMessage?.messageId ?? targetResponseMessageId,
        )
      : null) ??
    null;
  /** Set only for edited resubmissions; see `TSubmission.editPrefixLength`. */
  let editPrefixLength: number | undefined;
  /** Compaction appends a new turn; a regeneration alias can equal its saved anchor. */
  const initialResponseId =
    (compact ? `${v4()}_` : null) ??
    responseMessageId ??
    getPreliminaryRegenerateResponseMessageId(`${regenerateShaped ? messageId : intermediateId}`) ??
    `${v4()}_`;

  const initialResponse: TMessage = {
    sender: responseSender,
    text: '',
    endpoint: endpoint ?? '',
    parentMessageId: regenerateShaped ? messageId : intermediateId,
    messageId: initialResponseId,
    conversationId,
    unfinished: false,
    isCreatedByUser: false,
    model: convo?.model,
    error: false,
    iconURL,
    clientQueueParentMessageId: regenerateShaped ? (messageId ?? undefined) : intermediateId,
    /**
     * Seed the assistant placeholder with the turn's manually-invoked
     * skill names so `ContentParts` can render interim `SkillCall` cards
     * from the very first render: no round-trip through the `created`
     * SSE event required. Rides along with every subsequent spread
     * (`useStepHandler` response construction, `updateContent` result
     * spreads) and drops out naturally at `finalHandler` when the
     * server-backed `responseMessage` replacement takes over.
     */
    manualSkills: manualSkills.length > 0 ? manualSkills : undefined,
  };

  if (endpoint != null) {
    initialResponse.model = isAgentsEndpoint(endpoint)
      ? (conversation?.agent_id ?? '')
      : (conversation?.model ?? '');
    initialResponse.text = '';

    if (editedContent && latestMessage?.content) {
      /** Stamps off: the rerun appends provider parts at the prefix LENGTH,
       *  and a retained `streamedIndex` at or above it would collide with an
       *  appended part's render key (see `stripStreamedIndexStamps`). */
      initialResponse.content = withEditedPart(latestMessage.content, editedContent);
      /** Captured now, while it is still the retained prefix: a later resume
       *  sync replaces this array with the server's completion-local
       *  snapshot, after which its length no longer describes the offset. */
      editPrefixLength = initialResponse.content.length;
    } else if (addedConvo && conversation) {
      // Pre-populate placeholders for smooth UI - these will be overridden/extended
      // as SSE events arrive with actual content, preserving the agent-based agentId
      initialResponse.content = createDualMessageContent(
        conversation,
        addedConvo,
        endpointsConfig,
        modelSpecs,
      );
    } else {
      initialResponse.content = [];
    }
  }

  if (isContinued) {
    currentMessages = currentMessages.filter((msg) => msg.messageId !== responseMessageId);
  }

  const submissionMessages = regenerateShaped
    ? getRegenerateSubmissionMessages({
        messages: currentMessages,
        targetResponseMessage,
        initialResponseId: initialResponse.messageId,
      })
    : currentMessages;
  const continuedMessages =
    isContinued && editedContent == null && targetResponseMessage != null
      ? getRegenerateSubmissionMessages({
          messages: currentMessages,
          targetResponseMessage,
          initialResponseId: initialResponse.messageId,
          keepTarget: true,
        })
      : undefined;
  const regenerateMessages = regenerateShaped ? [...currentMessages] : undefined;

  const submission: TSubmission = {
    conversation: {
      ...conversation,
      ...(chatProjectId ? { chatProjectId } : {}),
      ...(latestCodeApprovalMode != null ? { codeApprovalMode: latestCodeApprovalMode } : {}),
      conversationId,
    },
    endpointOption,
    userMessage: {
      ...currentMsg,
      responseMessageId,
      overrideParentMessageId: isRegenerate ? messageId : null,
    },
    messages: submissionMessages,
    regenerateMessages,
    isEdited: isEditOrContinue,
    isContinued,
    isRegenerate: regenerateShaped,
    ...(compact && { compact: true }),
    initialResponse,
    isTemporary,
    ephemeralAgent,
    editedContent,
    editPrefixLength,
    addedConvo,
    manualSkills: manualSkills.length > 0 ? manualSkills : undefined,
    codeApprovalMode,
    codeEnvironmentMode,
    codeWorkspaces,
    clientRequestId,
    recoverySteerId: overrideRecoverySteerId,
    expectedPredecessorCreatedAt: overrideExpectedPredecessorCreatedAt,
    queuedMessageOrigin: overrideQueuedMessageOrigin,
    ...(sendUnchecked === true && { sendUnchecked }),
    ...(editOf != null && { editOf }),
  };

  return {
    submission,
    currentMsg,
    initialResponse,
    submissionMessages,
    ...(continuedMessages != null && { continuedMessages }),
    conversationId,
    regenerateShaped,
    isEditOrContinue,
    newChatPath,
    fileEffects,
    startsSubmitting: endpoint != null,
  };
}
