import { useCallback } from 'react';
import { QueryKeys, Constants } from 'librechat-data-provider';
import type { TMessage, TConversation, EventSubmission } from 'librechat-data-provider';
import type { EventHandlerContext } from './context';
import type { TFinalResData } from '../../../core';
import {
  hasRealTitle,
  getShownHistory,
  getAllContentText,
  hasConcreteConversationId,
  keepLocalCodeApprovalMode,
  mergeRegenerateFinalMessages,
  preserveStreamedContentIdentity,
  isInitialNewConversationSubmission,
  getExistingConversationAbortMessages,
} from '../../../core';

type FirstPart = { text?: string | { value?: string }; tool_call?: { auth?: string } };

/** The first content part's text value, read loosely the way a frame may carry it. */
const firstTextValue = (message?: Partial<TMessage> | null): string | undefined => {
  const text = (message?.content?.[0] as FirstPart | undefined)?.text;
  return typeof text === 'object' ? text?.value : undefined;
};

/** The auth URL of a first tool call that stopped to ask for sign-in. */
const firstToolAuth = (message?: Partial<TMessage> | null): string | undefined =>
  (message?.content?.[0] as FirstPart | undefined)?.tool_call?.auth;

const targetFields = ['endpoint', 'endpointType', 'model', 'spec', 'agent_id'] as const;

/** Fields the completed run may settle without changing the next turn's preset. */
const settledFields = [
  'conversationId',
  'createdAt',
  'updatedAt',
  'messages',
  'file_ids',
  'parentMessageId',
  'lastResponseAt',
  'lastResponseMessageId',
  'lastResponseIsManual',
  'lastSeenAt',
  'isMarkedUnread',
  'chatProjectId',
  'isTemporary',
  'expiredAt',
  'codeApprovalMode',
  'codeEnvironmentMode',
  'codeWorkspaces',
  'subagentThread',
] as const;

function mergePaneConversation(
  local: TConversation | null,
  finalized: TFinalResData['conversation'],
  submitted: EventSubmission['conversation'],
): TConversation {
  // A reattached run has no submitted target. Its final frame cannot claim the pane's pick.
  if (
    !local?.endpoint ||
    (submitted.endpoint != null &&
      !targetFields.some((key) => (local[key] ?? '') !== (submitted[key] ?? '')))
  ) {
    return { ...local, ...finalized } as TConversation;
  }

  // Keep the whole next-turn preset, including options absent on the new provider.
  const update = { ...local };
  for (const key of settledFields) {
    const value = finalized[key];
    if (value !== undefined) {
      Object.assign(update, { [key]: value });
    }
  }
  return update;
}

/** Settles a turn from its final frame. */
export type FinalHandler = (data: TFinalResData, submission: EventSubmission) => void;

/** Settles a finished turn: the final messages, the conversation it belongs to, and an early abort that restores the draft. */
export default function useFinalHandler(ctx: EventHandlerContext): FinalHandler {
  const {
    getMessages,
    setMessages,
    queryClient,
    setCompleted,
    runIndex,
    isAddedRequest,
    services,
    setConversation,
    setIsSubmitting,
    setShowStopButton,
    attachmentHandler,
    setSubmissionStart,
    restorePendingContext,
    reconcileFailedCodeDecision,
    preserveSubagentAtomsForNewConvoIdRef,
  } = ctx;
  const { conversations, drafts, focus, navigation, templates, titles } = services;
  const { announce: announcePolite } = focus;
  const { pathname, navigate } = navigation;

  const finalHandler = useCallback(
    (data: TFinalResData, submission: EventSubmission) => {
      const { requestMessage, responseMessage, conversation, runMessages } = data;
      const { messages, conversation: submissionConvo, isRegenerate = false } = submission;
      const serverConversation = conversation as TConversation;
      const isTemporary =
        submission.isTemporary === true || serverConversation?.isTemporary === true;
      setSubmissionStart(null);

      try {
        // Handle early abort - aborted before any response message was saved.
        if ((data as Record<string, unknown>).earlyAbort) {
          console.log('[finalHandler] Early abort detected - no response message saved');
          setShowStopButton(false);
          setIsSubmitting(false);

          const currentConvoId = submissionConvo.conversationId;
          const isInitialNewConvo = isInitialNewConversationSubmission(submission);
          const isExistingConvo =
            currentConvoId && currentConvoId !== Constants.NEW_CONVO && !isInitialNewConvo;
          if (isExistingConvo) {
            reconcileFailedCodeDecision(submission, currentConvoId);
            const abortMessages = getExistingConversationAbortMessages({
              messages,
              isRegenerate,
              currentMessages: getMessages(),
              regenerateMessages: submission.regenerateMessages,
            });
            setMessages(abortMessages);
            queryClient.setQueryData<TMessage[]>(
              [QueryKeys.messages, currentConvoId],
              abortMessages,
            );
            drafts.save({ id: currentConvoId, value: requestMessage?.text });
            restorePendingContext(
              currentConvoId,
              requestMessage?.quotes,
              requestMessage?.reasoningOverride,
            );
            return;
          }

          if (currentConvoId && currentConvoId !== Constants.NEW_CONVO) {
            conversations.remove(currentConvoId);
            queryClient.removeQueries({ queryKey: [QueryKeys.conversation, currentConvoId] });
            queryClient.removeQueries({ queryKey: [QueryKeys.messages, currentConvoId] });
          }
          setMessages([]);
          queryClient.setQueryData<TMessage[]>([QueryKeys.messages, Constants.NEW_CONVO], []);
          drafts.save({
            id: drafts.getId(runIndex, Constants.NEW_CONVO),
            value: requestMessage?.text,
          });
          restorePendingContext(
            String(Constants.NEW_CONVO),
            requestMessage?.quotes,
            requestMessage?.reasoningOverride,
          );
          if (pathname !== `/c/${Constants.NEW_CONVO}`) {
            navigate(`/c/${Constants.NEW_CONVO}`, { replace: true });
          }
          return;
        }

        if (
          drafts.settleApproval &&
          !isTemporary &&
          isAddedRequest !== true &&
          isInitialNewConversationSubmission(submission) &&
          serverConversation?.lastResponseMessageId != null &&
          serverConversation.lastResponseMessageId === responseMessage?.messageId
        ) {
          drafts.settleApproval(submission, serverConversation);
        }
        if (serverConversation?.isTemporary === true && conversation.conversationId) {
          conversations.remove(conversation.conversationId);
        }
        if (responseMessage?.attachments && responseMessage.attachments.length > 0) {
          responseMessage.attachments.forEach((attachment) => {
            const attachmentData = {
              ...attachment,
              messageId: responseMessage.messageId,
            };

            attachmentHandler({
              data: attachmentData,
              submission: submission as EventSubmission,
            });
          });
        }

        setCompleted((prev) => new Set(prev.add(submission.initialResponse.messageId)));

        const currentMessages = getMessages();
        /* Early return if messages are empty; i.e., the user navigated away */
        if (!currentMessages || currentMessages.length === 0) {
          return;
        }

        /* a11y announcements */
        announcePolite({ message: 'end', isStatus: true });
        announcePolite({ message: getAllContentText(responseMessage) });

        const isNewConvo = conversation.conversationId !== submissionConvo.conversationId;

        // Skip temporary conversations; the server never generates titles for them.
        if (isNewConvo && conversation.conversationId && !isTemporary) {
          titles.queue(conversation.conversationId);
        }

        const setFinalMessages = (id: string | null, _messages: TMessage[]) => {
          setMessages(_messages);
          queryClient.setQueryData<TMessage[]>([QueryKeys.messages, id], _messages);
        };

        const hasNoResponse =
          firstTextValue(responseMessage) === firstTextValue(submission.initialResponse) ||
          !!firstToolAuth(responseMessage);

        /** Handle edge case where stream is cancelled before any response, which creates a blank page */
        if (!conversation.conversationId && hasNoResponse) {
          const currentConvoId =
            (submissionConvo.conversationId ?? conversation.conversationId) || Constants.NEW_CONVO;
          if (isNewConvo && submissionConvo.conversationId) {
            conversations.remove(submissionConvo.conversationId);
          }

          const isNewChat =
            pathname === `/c/${Constants.NEW_CONVO}` && currentConvoId === Constants.NEW_CONVO;

          setFinalMessages(currentConvoId, isNewChat ? [] : [...messages]);
          drafts.save({
            id: drafts.getId(runIndex, currentConvoId),
            value: requestMessage?.text,
          });
          restorePendingContext(
            currentConvoId,
            requestMessage?.quotes,
            requestMessage?.reasoningOverride,
          );
          if (isNewChat) {
            focus.focusComposer();
            navigate(`/c/${Constants.NEW_CONVO}`, { replace: true });
          }
          return;
        }

        /* Reconcile the stream's final messages. */
        const currentMsgMap = new Map(currentMessages.map((m) => [m.messageId, m]));
        let finalMessages: TMessage[] = [];
        if (runMessages) {
          finalMessages = [...runMessages];
        } else if (isRegenerate && responseMessage) {
          finalMessages = mergeRegenerateFinalMessages({
            requestMessage,
            messages: submission.regenerateMessages ?? currentMessages ?? messages,
            responseMessage,
            initialResponseId: submission.initialResponse.messageId,
          });
        } else if (requestMessage != null && responseMessage != null) {
          finalMessages = [
            ...getShownHistory(messages, currentMsgMap, requestMessage.parentMessageId),
            requestMessage,
            responseMessage,
          ];
        }

        /* Preserve files and streamed content identity from current messages:
         * files fill in when the server response lacks them, and the persisted
         * (compacted) content is stamped with the indexes it streamed at so
         * index-keyed renders don't remount the settled message. */
        if (finalMessages.length > 0) {
          for (let i = 0; i < finalMessages.length; i++) {
            const msg = finalMessages[i];
            const currentMsg = currentMsgMap.get(msg.messageId);
            if (!currentMsg) {
              continue;
            }
            const preservedFiles =
              msg.files == null && currentMsg.files?.length ? currentMsg.files : undefined;
            const content = preserveStreamedContentIdentity(currentMsg.content, msg.content);
            if (preservedFiles == null && content === msg.content) {
              continue;
            }
            finalMessages[i] = {
              ...msg,
              ...(preservedFiles != null ? { files: preservedFiles } : {}),
              ...(content !== msg.content ? { content } : {}),
            };
          }
        }

        if (finalMessages.length > 0) {
          setFinalMessages(conversation.conversationId, finalMessages);
        }

        /** The run was joined without the turn before it, whose read was too slow or failed. */
        const answered = requestMessage?.parentMessageId;
        if (
          !isRegenerate &&
          answered &&
          answered !== Constants.NO_PARENT &&
          !finalMessages.some((message) => message.messageId === answered)
        ) {
          queryClient.invalidateQueries([QueryKeys.messages, conversation.conversationId]);
        }

        if (isNewConvo && submissionConvo.conversationId) {
          conversations.remove(submissionConvo.conversationId);
        }

        /** Stream snapshots cannot overwrite a rename or generated title already in the cache. */
        if (setConversation && isAddedRequest !== true) {
          /* Pair the durable server stamp with the exact final messages cache object before
           * point/list cache events can ask useConversationSeen to acknowledge it. */
          const serverLastResponseAt = serverConversation.lastResponseAt;
          if (conversation.conversationId && !isTemporary && serverLastResponseAt) {
            conversations.commitReply(conversation.conversationId, {
              lastResponseAt: serverLastResponseAt,
              lastResponseMessageId: serverConversation.lastResponseMessageId,
              updatedAt: serverConversation.updatedAt,
            });
          }
          setConversation((prevState) => {
            const titleState = conversations.getTitle({
              conversationId: conversation.conversationId,
              titleSetByUser: conversation.titleSetByUser,
              titleRevision: conversation.titleRevision,
              authoritative: true,
              currentTitle:
                !conversation.titleSetByUser &&
                !hasRealTitle(conversation.title) &&
                prevState?.conversationId === conversation.conversationId &&
                hasRealTitle(prevState.title)
                  ? prevState.title
                  : conversation.title,
            });
            if (conversation.conversationId) {
              conversations.update(conversation.conversationId, (convo) => ({
                ...convo,
                ...titleState,
              }));
              queryClient.setQueryData<TConversation>(
                [QueryKeys.conversation, conversation.conversationId],
                (cachedConvo) => {
                  const merged = keepLocalCodeApprovalMode(
                    { ...cachedConvo, ...serverConversation } as TConversation,
                    prevState?.conversationId === conversation.conversationId
                      ? prevState
                      : cachedConvo,
                    conversation.conversationId,
                  );
                  Object.assign(merged, titleState);
                  return merged;
                },
              );
            }
            const previousId = prevState?.conversationId;
            const adoptsRun = hasConcreteConversationId(previousId)
              ? previousId === submissionConvo.conversationId
              : previousId === Constants.NEW_CONVO &&
                pathname === `/c/${Constants.NEW_CONVO}` &&
                !hasConcreteConversationId(submissionConvo.conversationId);
            if (previousId != null && previousId !== conversation.conversationId && !adoptsRun) {
              return prevState;
            }
            return Object.assign(
              keepLocalCodeApprovalMode(
                mergePaneConversation(prevState, conversation, submissionConvo),
                prevState,
                conversation.conversationId,
              ),
              titleState,
            );
          });

          if (conversation.conversationId && submission.ephemeralAgent) {
            templates.apply({
              targetId: conversation.conversationId,
              sourceId: submissionConvo.conversationId,
              ephemeralAgent: submission.ephemeralAgent,
              specName: submission.conversation?.spec,
            });
          }

          if (conversation.chatProjectId) {
            queryClient.invalidateQueries([QueryKeys.projects]);
            queryClient.invalidateQueries([QueryKeys.project, conversation.chatProjectId]);
          }

          if (pathname === `/c/${Constants.NEW_CONVO}`) {
            preserveSubagentAtomsForNewConvoIdRef.current = conversation.conversationId;
            navigate(`/c/${conversation.conversationId}`, { replace: true });
          }
        }
      } finally {
        setShowStopButton(false);
        setIsSubmitting(false);
      }
    },
    [
      navigate,
      getMessages,
      setMessages,
      queryClient,
      setCompleted,
      runIndex,
      isAddedRequest,
      announcePolite,
      setConversation,
      setIsSubmitting,
      setShowStopButton,
      pathname,
      conversations,
      drafts,
      focus,
      templates,
      titles,
      attachmentHandler,
      setSubmissionStart,
      restorePendingContext,
      reconcileFailedCodeDecision,
      preserveSubagentAtomsForNewConvoIdRef,
    ],
  );

  return finalHandler;
}
