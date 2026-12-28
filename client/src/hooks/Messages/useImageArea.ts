import { useCallback, useContext, useSyncExternalStore } from 'react';
import { useStore } from 'jotai';
import { Constants, isAgentsEndpoint } from 'librechat-data-provider';
import { readAreaTurn, liveAreaSentId, nextAreaAttempt } from '@librechat/chat';
import {
  ChatContext,
  useSubmission,
  submissionByIndex,
  isSubmittingFamily,
} from '@librechat/chat/react';
import type { TImageEdit, TAttachment } from 'librechat-data-provider';
import type { ImageArea } from '@librechat/chat/react';
import { MessagesViewContext } from '~/Providers/MessagesViewContext';
import { useGetAgentByIdQuery } from '~/data-provider/Agents/queries';
import { useAddedChatContext } from '~/Providers/AddedChatContext';

const NO_ATTACHMENTS: Record<string, TAttachment[] | undefined> = {};
const useNoAttachments = () => NO_ATTACHMENTS;
const subscribeNothing = () => () => undefined;
const noRevision = () => 0;

/**
 * Editing an area of a picture from the chat that shows it: offered where the chat's agent can,
 * and not at all in a shared or read-only view.
 */
export default function useImageArea(fileId: string, sentId: string | null): ImageArea | null {
  const chat = useContext(ChatContext);
  const view = useContext(MessagesViewContext);
  const added = useAddedChatContext()?.conversation;
  const store = useStore();
  const conversation = chat?.conversation;
  const conversationId = conversation?.conversationId;
  const offered = chat != null && view?.readOnly !== true;
  const agentId = isAgentsEndpoint(conversation?.endpoint) ? conversation?.agent_id : undefined;
  const { data: agent } = useGetAgentByIdQuery(offered ? agentId : undefined);
  useSyncExternalStore(
    chat?.subscribeMessages ?? subscribeNothing,
    chat?.getMessagesRevision ?? noRevision,
  );
  /* The contract's hook, which each provider keeps stable. */
  const live = (chat?.useLiveAttachments ?? useNoAttachments)();

  const ask = chat?.ask;
  const regenerate = chat?.regenerate;
  const getMessages = chat?.getMessages;
  const index = chat?.index ?? 0;
  const submission = useSubmission(index);
  const send = useCallback(
    (edit: TImageEdit, text: string, previous?: string | null) => {
      const attempt = previous ? nextAreaAttempt(getMessages?.(), previous, edit, text) : null;
      if (attempt?.kind === 'again') {
        if (regenerate?.(attempt.target) === false) {
          return null;
        }
        return liveAreaSentId(store.get(submissionByIndex(index)), conversationId);
      }
      const prompt = attempt?.prompt;
      /* Nothing staged for the composer's next message goes with this one. */
      const refused = ask?.(
        {
          text,
          ...(prompt && {
            parentMessageId: prompt.parentMessageId ?? (Constants.NO_PARENT as string),
          }),
        },
        {
          overrideImageEdit: edit,
          overrideFiles: prompt?.files ?? [],
          overrideQuotes: prompt?.quotes ?? [],
          overrideManualSkills: prompt?.manualSkills ?? [],
          overrideReasoning: prompt?.reasoningOverride ?? null,
        },
      );
      return refused === false
        ? null
        : liveAreaSentId(store.get(submissionByIndex(index)), conversationId);
    },
    [ask, regenerate, getMessages, index, store, conversationId],
  );

  if (!chat || !offered) {
    return null;
  }

  const messages = chat.getMessages();
  const latestId = chat.latestMessageId;
  const isSubmitting = chat.isSubmitting;
  const liveSentId = isSubmitting ? liveAreaSentId(submission, conversationId) : null;
  const turnOf = (id: string) =>
    readAreaTurn({
      messages,
      sentId: id,
      source: fileId,
      liveSentId,
      latestId,
      live,
    });

  return {
    supported: agent?.imageEdit === true && added == null,
    running: isSubmitting,
    turn: sentId == null ? null : turnOf(sentId),
    turnOf,
    send,
    stop: (targetSentId?: string | null) => {
      if (!store.get(isSubmittingFamily(index))) {
        return;
      }
      const currentLiveId = liveAreaSentId(store.get(submissionByIndex(index)), conversationId);
      if (currentLiveId == null || (targetSentId != null && currentLiveId !== targetSentId)) {
        return;
      }
      void chat.stopGenerating();
    },
  };
}
