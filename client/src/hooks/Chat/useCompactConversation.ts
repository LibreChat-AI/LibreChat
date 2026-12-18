import { useCallback, useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useToastContext } from '@librechat/client';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Constants, isCompactedLeaf, MutationKeys, dataService } from 'librechat-data-provider';
import {
  activeGenerationCreatedAtByConvoId,
  recordCompactionAtom,
  useCompactionPhase,
  useChatActions,
} from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import { useLatestMessageSelect } from '~/hooks/Messages/useLatestMessage';
import { useChatContext } from '~/Providers/ChatContext';
import useLocalize from '~/hooks/useLocalize';

/** Conversation whose compaction this client submitted and is still streaming. */
export const compactingConversationAtom = atom<string | null>(null);

/**
 * What compaction reads of the branch's leaf: its id, and whether a summary can be anchored on
 * it. A reply streaming into the leaf changes neither, so the projection holds its identity and
 * the action's readers sit out the stream.
 */
const pickLeaf = (tail: TMessage | null): { messageId: string; compactable: boolean } | null =>
  tail && {
    messageId: tail.messageId,
    compactable: tail.parentMessageId != null && !isCompactedLeaf(tail),
  };

export { supportsCompaction } from '@librechat/chat';

/**
 * Manual context compaction. Submits a summarize-only turn hung off the
 * branch's leaf through the ordinary chat pipeline: the summary streams into
 * a response placeholder under the leaf, exactly like the automatic detour's,
 * and is persisted as the boundary every later turn starts from.
 */
export default function useCompactConversation(queueEnabled = false) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { index, conversation } = useChatContext();
  const { sendMessage, status } = useChatActions();
  const isSubmitting = status === 'submitted' || status === 'streaming';
  const leaf = useLatestMessageSelect(index, pickLeaf);
  const [compactingConversation, setCompactingConversation] = useAtom(compactingConversationAtom);

  const conversationId = conversation?.conversationId;
  const hasConversation =
    conversationId != null &&
    conversationId !== Constants.NEW_CONVO &&
    conversationId !== Constants.PENDING_CONVO;
  const isCompacting = isSubmitting && compactingConversation === conversationId;
  const generationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(conversationId ?? ''),
  );
  const phase = useCompactionPhase(conversationId ?? '');
  const record = useSetAtom(recordCompactionAtom);
  const { mutate, variables, isLoading } = useMutation({
    mutationKey: [MutationKeys.queueLiveCompaction],
    mutationFn: dataService.queueLiveCompaction,
    onSuccess: (_result, { conversationId, generationCreatedAt }) =>
      record(conversationId, generationCreatedAt, 'queued'),
    onError: () => showToast({ message: localize('com_ui_context_compaction_queue_failed') }),
  });
  const isQueueing =
    isLoading &&
    variables?.conversationId === conversationId &&
    variables?.generationCreatedAt === generationCreatedAt;
  const isQueued = isSubmitting && (phase === 'queued' || (phase == null && isQueueing));
  const canCompact =
    hasConversation &&
    (isSubmitting
      ? queueEnabled && generationCreatedAt != null && !isCompacting && !isQueueing && phase == null
      : leaf?.compactable === true);

  /** The marker lives from the submission until the turn it started settles:
   *  cleared on the submitting → idle edge, or on a mount that finds the
   *  chat already idle (the turn finished while this view was away), never
   *  on the idle render that precedes the submit. */
  const wasSubmitting = useRef(isSubmitting);
  const mounted = useRef(false);
  useEffect(() => {
    const settled = wasSubmitting.current && !isSubmitting;
    const mountedIdle = !mounted.current && !isSubmitting;
    mounted.current = true;
    wasSubmitting.current = isSubmitting;
    if ((settled || mountedIdle) && compactingConversation != null) {
      setCompactingConversation(null);
    }
  }, [isSubmitting, compactingConversation, setCompactingConversation]);

  const compact = useCallback(() => {
    if (!canCompact || conversationId == null) return;
    if (isSubmitting && generationCreatedAt != null) {
      mutate({ conversationId, generationCreatedAt });
      return;
    }
    if (leaf == null) return;
    setCompactingConversation(conversationId);
    /** The leaf is both the placeholder's parent and the server-side anchor
     *  (`parentMessageId` is what the controller compacts up to). */
    const accepted = sendMessage(
      {
        text: '',
        conversationId,
        messageId: leaf.messageId,
        parentMessageId: leaf.messageId,
      },
      { compact: true },
    );
    if (accepted === false) {
      setCompactingConversation(null);
    }
  }, [
    canCompact,
    conversationId,
    isSubmitting,
    generationCreatedAt,
    mutate,
    leaf,
    sendMessage,
    setCompactingConversation,
  ]);

  return { compact, canCompact, isCompacting, isQueued };
}
