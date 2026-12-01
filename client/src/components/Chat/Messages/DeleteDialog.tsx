import { useRef } from 'react';
import { mainTextareaId } from '@librechat/chat';
import { useRecoilTransaction_UNSTABLE } from 'recoil';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Constants, dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  OGDialog,
  OGDialogTemplate,
  Button,
  useLocalize,
  useToastContext,
} from '@librechat/client';
import type { MessagesHost } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ActiveJobsResponse } from '~/data-provider';
import { artifactsState, currentArtifactId, artifactsVisibility } from '~/store/artifacts';
import { getResponseErrorCode } from '~/utils/errors';

type Undo = {
  parent: TMessage['parentMessageId'];
  removed: TMessage;
  index: number;
  promoted: Set<string>;
};
type Variables = Parameters<typeof dataService.deleteMessage>[0];
type Props = Parameters<NonNullable<MessagesHost['renderDeleteDialog']>>[0] & {
  callbacks?: Parameters<typeof useDeleteMessage>[2];
};

/** Delete one message and keep later replies reconnected to its parent. The
 *  returned `remove` refuses, with a toast, while a run or another delete is in flight. */
export function useDeleteMessage(
  conversationId: string | null | undefined,
  messageId: string,
  callbacks?: { onSuccess?: () => void; onSettled?: () => void },
) {
  const queryClient = useQueryClient();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const key = [QueryKeys.messages, conversationId];
  /** Set from the click, which the mutation's own loading flag trails by a render. */
  const inflight = useRef(false);
  const removeArtifacts = useRecoilTransaction_UNSTABLE(
    ({ get, set, reset }) =>
      () => {
        const artifacts = get(artifactsState);
        if (!artifacts) return;
        const owned = Object.entries(artifacts).filter(
          ([, artifact]) => artifact?.messageId === messageId,
        );
        if (!owned.length) return;
        const remaining = { ...artifacts };
        const selected = get(currentArtifactId);
        for (const [id] of owned) {
          delete remaining[id];
          if (id === selected) {
            reset(currentArtifactId);
            set(artifactsVisibility, false);
          }
        }
        set(artifactsState, remaining);
      },
    [messageId],
  );
  const mutationKey = [MutationKeys.deleteMessage, conversationId];
  const mutation = useMutation<void, unknown, Variables, Undo | undefined>({
    mutationKey,
    mutationFn: dataService.deleteMessage,
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData<TMessage[]>(key);
      const index = before?.findIndex((row) => row.messageId === messageId) ?? -1;
      const removed = before?.[index];
      if (!before || !removed) return;
      const parent =
        removed.parentMessageId === messageId
          ? Constants.NO_PARENT
          : (removed.parentMessageId ?? Constants.NO_PARENT);
      const promoted = new Set<string>();
      queryClient.setQueryData<TMessage[]>(
        key,
        before.flatMap<TMessage>((row) => {
          if (row.messageId === messageId) return [];
          if (row.parentMessageId !== messageId) return [row];
          promoted.add(row.messageId);
          return [{ ...row, parentMessageId: parent }];
        }),
      );
      return { removed, index, promoted, parent };
    },
    onError: (_error, _variables, context) => {
      if (context) {
        const { removed, index, promoted, parent } = context;
        queryClient.setQueryData<TMessage[]>(key, (rows) => {
          if (!rows) return rows;
          const restored = rows.map((row) =>
            promoted.has(row.messageId) && row.parentMessageId === parent
              ? { ...row, parentMessageId: messageId }
              : row,
          );
          if (!rows.some((row) => row.messageId === messageId)) restored.splice(index, 0, removed);
          return restored;
        });
      }
      const reasons = new Map([
        ['assistants_history_locked', 'com_ui_delete_message_assistants_unavailable'],
        ['agent_history_locked', 'com_ui_delete_message_agent_thread'],
        ['compaction_history_locked', 'com_ui_delete_message_compacted'],
        ['conversation_busy', 'com_ui_delete_message_busy'],
      ] as const);
      const code = getResponseErrorCode<
        | 'agent_history_locked'
        | 'assistants_history_locked'
        | 'compaction_history_locked'
        | 'conversation_busy'
      >(_error);
      const reason = (code && reasons.get(code)) ?? 'com_ui_delete_message_failed';
      showToast({ message: localize(reason), status: 'error' });
    },
    onSuccess: () => {
      callbacks?.onSuccess?.();
      removeArtifacts();
      for (const namespace of [QueryKeys.toolCallPart, QueryKeys.subagentAttachmentCalls]) {
        queryClient.removeQueries({ queryKey: [namespace, conversationId, messageId] });
      }
    },
    onSettled: async () => {
      inflight.current = false;
      callbacks?.onSettled?.();
      if (document.activeElement === document.body)
        document.getElementById(mainTextareaId)?.focus();
      await Promise.all(
        [
          key,
          [QueryKeys.playground, conversationId],
          [QueryKeys.searchResults],
          [QueryKeys.searchConversations],
          [QueryKeys.sharedLinks],
          [QueryKeys.sharedMessages],
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
  });
  const remove = () => {
    if (!conversationId || inflight.current || mutation.isLoading) return false;
    const jobs = queryClient.getQueryData<ActiveJobsResponse>([QueryKeys.activeJobs]);
    const deleting = queryClient.isMutating({ mutationKey }) > 0;
    if (deleting || jobs?.activeJobIds.includes(conversationId)) {
      showToast({
        message: localize(
          deleting ? 'com_ui_delete_message_pending' : 'com_ui_delete_message_busy',
        ),
        status: 'error',
      });
      return false;
    }
    inflight.current = true;
    mutation.mutate({ conversationId, messageId });
    return true;
  };
  return { remove, isLoading: mutation.isLoading };
}

export default function DeleteDialog({
  conversation,
  messageId,
  onClose,
  triggerRef,
  callbacks,
}: Props) {
  const localize = useLocalize();
  const conversationId = conversation.conversationId;
  const { remove, isLoading } = useDeleteMessage(conversationId, messageId, callbacks);
  return (
    <OGDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      triggerRef={triggerRef}
    >
      <OGDialogTemplate
        className="max-w-md"
        title={localize('com_ui_delete_message')}
        description={localize('com_ui_delete_message_confirm')}
        selection={
          <Button
            variant="destructive"
            disabled={!conversationId || isLoading}
            onClick={() => {
              remove();
              onClose();
            }}
          >
            {localize('com_ui_delete')}
          </Button>
        }
      />
    </OGDialog>
  );
}
