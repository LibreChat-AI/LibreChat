import { useEffect, useRef } from 'react';
import { useStore, useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, EModelEndpoint, isRetiredEndpoint } from 'librechat-data-provider';
import type { ChatSubmissionKind } from 'librechat-data-provider';
import type { TAskFunction, TRegenerateFunction } from '../../core';
import type { ChatTurnsParams, TurnServices } from './host';
import {
  buildTurn,
  resolveSender,
  resolveTurnCode,
  createRegenerate,
  shownTurnMessages,
  isSubmittableMessage,
  isInlineablePastedText,
  markComposerFilesTaken,
  hasPendingAssistantParent,
} from '../../core';
import {
  getReasoningStateKey,
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '../composer';
import {
  submissionStartFamily,
  showStopButtonByIndex,
  launchedConversationFamily,
  sentMessageFamily,
} from '../generation';
import { exceedsInlinePasteLimit } from '../../core/turns/size';
import { revealedQueuedTurnFamily } from '../steer/atoms';
import { siblingIdxFamily, siblingKey } from '../thread';
import { mergeReplies } from '../../core/turns/replies';
import { resolveSubmittedReasoning } from './reasoning';
import { activeUsageResponseIdFamily } from '../usage';
import { isSubmittingFamily } from '../submission';
import { adoptFirstQueue } from '../steer/queue';
import { isHistoryRevalidating } from './guards';

/**
 * Submits and regenerates turns for one pane: refuses a send the chat cannot take yet, drains
 * the composer's queued skills, quotes and reasoning, builds the turn and publishes it. The app
 * supplies only what it owns through `services`: its endpoint and agent catalogs, routing,
 * composer files, code workspace and logging.
 */
export function useTurns(
  {
    index,
    files,
    setFiles,
    getMessages,
    setMessages,
    isSubmitting,
    getLatestMessage,
    setSubmission,
    setConversation,
    conversation: immutableConversation,
  }: ChatTurnsParams,
  services: TurnServices,
): { ask: TAskFunction; regenerate: TRegenerateFunction } {
  const store = useStore();
  const queryClient = useQueryClient();
  const setIsSubmitting = useSetAtom(isSubmittingFamily(index));
  const setSubmissionStart = useSetAtom(submissionStartFamily(index));
  const setShowStopButton = useSetAtom(showStopButtonByIndex(index));
  const { logger } = services;

  /**
   * `ask` refuses while `isSubmitting`, but that value only reads true from the next commit
   * onwards: a double Enter or a double click inside one browser task would both pass that
   * check and start two generations. This ref closes the gap synchronously, matching the queue
   * send lock shared by `useSteering` and `useQueueDrain`.
   *
   * Released on every commit that is not submitting rather than only on a `true -> false`
   * transition: a start that never flips `isSubmitting` here (it can be set from the SSE
   * handler, and a start that fails outright never sets it at all) would otherwise latch the
   * composer shut for good.
   */
  const askInFlightRef = useRef(false);
  useEffect(() => {
    if (!isSubmitting) {
      askInFlightRef.current = false;
    }
  });

  const ask: TAskFunction = (
    {
      text,
      overrideConvoId,
      overrideUserMessageId,
      parentMessageId = null,
      conversationId = null,
      messageId = null,
    },
    {
      editedContent = null,
      editedMessageId = null,
      isRegenerate = false,
      isRetry = false,
      isContinued = false,
      isEdited = false,
      compact = false,
      overrideMessages,
      overrideFiles,
      targetResponseMessageId,
      overrideManualSkills,
      overrideQuotes,
      overrideReasoning,
      addedConvo,
      overrideClientRequestId,
      overrideRecoverySteerId,
      overrideExpectedPredecessorCreatedAt,
      overrideQueuedMessageOrigin,
    } = {},
  ) => {
    /** A compaction sends no text: it replays the branch, like a regenerate, with the response
     *  placeholder parented onto the leaf. */
    const regenerateShaped = isRegenerate || compact;
    const replaysTurn = regenerateShaped || isContinued || isEdited;
    const takeQuotes = !replaysTurn && overrideQuotes == null;
    const repliesAtom = pendingRepliesByConvoId(
      conversationId ?? immutableConversation?.conversationId ?? Constants.NEW_CONVO,
    );
    /** Only a send from the composer spends them: an edited or repeated one names its own files. */
    const replies = takeQuotes && overrideFiles == null ? store.get(repliesAtom) : [];
    text = mergeReplies(text.trim(), replies);
    /**
     * Attached files make an otherwise empty draft submittable, e.g. replying to an agent that
     * asked for a document upload. When a caller supplies `overrideFiles`, that array is
     * authoritative, even when empty. A text-only App action must not become submittable just
     * because the user has staged a file for a different, unsent composer message.
     */
    const availableFileCount = overrideFiles == null ? (files?.size ?? 0) : overrideFiles.length;
    if (
      askInFlightRef.current ||
      !!isSubmitting ||
      store.get(revealedQueuedTurnFamily(immutableConversation?.conversationId ?? '')) != null ||
      (!regenerateShaped && !isSubmittableMessage(text, availableFileCount))
    ) {
      return false;
    }

    if (!regenerateShaped && overrideFiles == null && files != null) {
      for (const file of files.values()) {
        if (file.progress < 1 && !isInlineablePastedText(file)) {
          return false;
        }
      }
    }

    /** The builder resolves `promptPrefix` on its copy; the pane's conversation stays as is. */
    const conversation = immutableConversation == null ? null : { ...immutableConversation };
    if (
      isRetiredEndpoint(conversation?.endpoint) ||
      isRetiredEndpoint(conversation?.endpointType) ||
      services.canSubmit?.(conversation) === false
    ) {
      return false;
    }
    const codeDecision = resolveTurnCode(services.readCodeInputs(), conversation);
    if (codeDecision == null) {
      logger.warn('[useTurns] Refusing to send without an available code workspace');
      return false;
    }

    const endpoint = conversation?.endpoint;
    if (endpoint === null) {
      console.error('No endpoint available');
      return false;
    }

    conversationId = conversationId ?? conversation?.conversationId ?? null;
    if (conversationId == 'search') {
      console.error('cannot send any message under search view!');
      return false;
    }

    const cachedMessages = getMessages(conversationId);
    const isExistingConversation = conversationId != null && conversationId !== Constants.NEW_CONVO;
    if (isExistingConversation && overrideMessages == null && cachedMessages == null) {
      logger.warn('[useTurns] Refusing to send before existing conversation history loads');
      return false;
    }

    /**
     * Warm-switch revalidation guard: a navigation invalidates the target's cache and renders it
     * while a background refetch reconciles. Deriving parentMessageId from that cache could fork
     * from an outdated tail, so refuse (the composer keeps the text) until the refetch settles.
     */
    if (
      isExistingConversation &&
      overrideMessages == null &&
      isHistoryRevalidating(queryClient, conversationId)
    ) {
      logger.warn('[useTurns] Refusing to send while conversation history revalidates');
      return false;
    }

    const latestMessage = getLatestMessage();
    if (isContinued && !latestMessage) {
      console.error('cannot continue AI message without latestMessage!');
      return false;
    }

    if (parentMessageId == null && hasPendingAssistantParent(latestMessage)) {
      logger.warn(
        '[useTurns] Refusing to append to a preliminary assistant message',
        latestMessage,
      );
      return false;
    }

    const convoKey = conversationId ?? Constants.NEW_CONVO;
    const endpointsConfig = services.getEndpointsConfig();
    // Read the staged context now; only consume it once the whole send is accepted.
    const skillsAtom = pendingManualSkillsByConvoId(convoKey);
    const quotesAtom = pendingQuotesByConvoId(convoKey);
    const takeSkills = !replaysTurn && overrideManualSkills == null;
    const manualSkills = overrideManualSkills ?? (takeSkills ? store.get(skillsAtom) : []);
    const quotes = overrideQuotes ?? (takeQuotes ? store.get(quotesAtom) : []);
    const reasoningAtom = pendingReasoningOverrideFamily(
      getReasoningStateKey(conversationId, index),
    );
    const takeReasoning = overrideReasoning === undefined && !replaysTurn;
    const stagedReasoning = takeReasoning ? store.get(reasoningAtom) : undefined;
    let reasoningOverride = overrideReasoning ?? stagedReasoning;
    let keepReasoning = false;
    if (reasoningOverride != null) {
      const resolved = resolveSubmittedReasoning({
        queryClient,
        agentsMap: services.agentsMap,
        endpoint,
        conversation,
        endpointsConfig,
        reasoningOverride,
        drainedReasoning: takeReasoning,
        stagedReasoning,
      });
      reasoningOverride = resolved.reasoningOverride;
      keepReasoning = resolved.restoreStaged;
    }

    const turn = buildTurn({
      text,
      params: { text, overrideConvoId, overrideUserMessageId, parentMessageId, messageId },
      options: {
        editedContent: editedContent ?? undefined,
        editedMessageId,
        isRegenerate,
        isContinued,
        isEdited,
        compact,
        overrideMessages,
        overrideFiles,
        targetResponseMessageId,
        addedConvo,
        overrideClientRequestId,
        overrideRecoverySteerId,
        overrideExpectedPredecessorCreatedAt,
        overrideQueuedMessageOrigin,
      },
      conversationId,
      conversation,
      latestMessage,
      cachedMessages,
      files,
      canClearFiles: setFiles != null,
      routeProjectId: services.getRouteProjectId(),
      endpointsConfig,
      modelSpecs: services.modelSpecs,
      user: services.user,
      isTemporary: services.isTemporary,
      ephemeralAgent: services.getEphemeralAgent(convoKey),
      getSender: (endpointOption) =>
        resolveSender(endpointOption, endpointsConfig, services.modelSpecs),
      userKey: endpoint !== EModelEndpoint.agents ? services.getUserKey() : undefined,
      manualSkills,
      quotes,
      reasoningOverride,
      code: codeDecision.code,
    });
    const { submission, currentMsg, initialResponse, fileEffects } = turn;
    if (fileEffects?.canceledUploadIds?.length && exceedsInlinePasteLimit(submission)) {
      services.notifyPasteTooLarge?.();
      return false;
    }

    if (takeSkills && manualSkills.length > 0) {
      store.set(skillsAtom, []);
    }
    if (takeQuotes && quotes.length > 0) {
      store.set(quotesAtom, []);
    }
    if (replies.length > 0) {
      store.set(repliesAtom, []);
    }
    if (stagedReasoning != null && !keepReasoning) {
      store.set(reasoningAtom, undefined);
    }
    setShowStopButton(false);
    conversationId = turn.conversationId;
    logger.log('message_state', initialResponse);

    if (turn.newChatPath != null) {
      services.openNewChat(turn.newChatPath);
    }
    if (fileEffects != null && setFiles) {
      markComposerFilesTaken([
        ...(fileEffects.canceledUploadIds ?? []),
        ...(fileEffects.replacedFileIds ?? []),
      ]);
      services.releaseFiles(fileEffects.submittedFileIds);
      if (fileEffects.canceledUploadIds?.length) {
        services.cancelUploads?.(fileEffects.canceledUploadIds);
      }
      if (fileEffects.replacedFileIds?.length) {
        services.discardFiles?.(fileEffects.replacedFileIds);
      }
      if (fileEffects.clearComposer) {
        setFiles(new Map());
        services.clearFilesToDelete();
      }
    }
    if (turn.startsSubmitting) {
      setIsSubmitting(true);
      setShowStopButton(true);
    }

    /** Bound before the optimistic tail is published, not after the first provider event: a
     *  waiting request already owns a turn even when no usage exists. */
    store.set(
      activeUsageResponseIdFamily(conversationId ?? Constants.NEW_CONVO),
      initialResponse.messageId,
    );

    setMessages(shownTurnMessages(turn));
    if (!turn.regenerateShaped && !isContinued) {
      store.set(sentMessageFamily(index), currentMsg.messageId);
    }
    if (turn.regenerateShaped && initialResponse.parentMessageId != null) {
      store.set(siblingIdxFamily(siblingKey(initialResponse.parentMessageId)), 0);
    }

    /** Carries the submitted choice through the first saved-chat event instead of re-deriving
     *  it from agent defaults. Optimistic: the stream's error path reconciles an existing chat
     *  with its authoritative server decision if admission fails. */
    setConversation((current) =>
      current == null || current.conversationId !== conversation?.conversationId
        ? current
        : codeDecision.apply(current),
    );
    /** Armed at the point of no return: every refusal above returns before it, so a rejected
     *  send never has to unwind the guard, and `ask` runs to completion synchronously, which is
     *  the whole window it has to cover. */
    askInFlightRef.current = true;
    if (turn.newChatPath != null) {
      adoptFirstQueue(store, cachedMessages);
    }
    setSubmissionStart(Date.now());
    store.set(launchedConversationFamily(index), submission.conversation);
    /** Automatic queue recovery and compaction are not new user submissions. */
    if (
      !compact &&
      overrideQueuedMessageOrigin == null &&
      overrideRecoverySteerId == null &&
      services.onProductSubmission
    ) {
      let kind: ChatSubmissionKind = 'send';
      if (isRetry) kind = 'retry';
      else if (isContinued) kind = 'continue';
      else if (isEdited) kind = 'edit';
      else if (isRegenerate) kind = 'regenerate';
      try {
        const context = services.onProductSubmission(submission, kind);
        if (context && 'then' in context) {
          void context.catch(() => {});
        } else {
          submission.productTrackingContext = context;
        }
      } catch {
        // Analytics must not prevent a chat submission.
      }
    }
    setSubmission(submission);
    logger.dir('message_stream', {
      conversationId,
      messageId: currentMsg.messageId,
      parentMessageId: currentMsg.parentMessageId,
      isEdited: turn.isEditOrContinue,
      isRegenerate: turn.regenerateShaped,
      isContinued,
    });
  };

  return { ask, regenerate: createRegenerate(ask, getMessages) };
}
