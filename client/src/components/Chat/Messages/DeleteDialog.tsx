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
type Props = Parameters<NonNullable<MessagesHost['renderDeleteDialog']>>[0];

export default function DeleteDialog({ conversation, messageId, onClose, triggerRef }: Props) {
  const queryClient = useQueryClient();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const conversationId = conversation.conversationId;
  const key = [QueryKeys.messages, conversationId];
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
        ['assistants_history_locked', 'com_ui_conversation_read_only'],
        ['CONVERSATION_ENDPOINT_RETIRED', 'com_ui_conversation_read_only'],
        ['agent_history_locked', 'com_ui_delete_message_agent_thread'],
        ['compaction_history_locked', 'com_ui_delete_message_compacted'],
        ['conversation_busy', 'com_ui_delete_message_busy'],
      ] as const);
      const code = getResponseErrorCode<
        | 'agent_history_locked'
        | 'assistants_history_locked'
        | 'CONVERSATION_ENDPOINT_RETIRED'
        | 'compaction_history_locked'
        | 'conversation_busy'
      >(_error);
      const reason = (code && reasons.get(code)) ?? 'com_ui_delete_message_failed';
      showToast({ message: localize(reason), status: 'error' });
    },
    onSuccess: () => {
      removeArtifacts();
      for (const namespace of [QueryKeys.toolCallPart, QueryKeys.subagentAttachmentCalls]) {
        queryClient.removeQueries({ queryKey: [namespace, conversationId, messageId] });
      }
    },
    onSettled: async () => {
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
        title={localize('com_ui_delete_message_title')}
        description={localize('com_ui_delete_message_confirm')}
        selection={
          <Button
            variant="destructive"
            disabled={!conversationId || mutation.isLoading}
            onClick={() => {
              if (!conversationId || mutation.isLoading) return;
              const jobs = queryClient.getQueryData<ActiveJobsResponse>([QueryKeys.activeJobs]);
              const deleting = queryClient.isMutating({ mutationKey }) > 0;
              if (deleting || jobs?.activeJobIds.includes(conversationId)) {
                showToast({
                  message: localize(
                    deleting ? 'com_ui_delete_message_pending' : 'com_ui_delete_message_busy',
                  ),
                  status: 'error',
                });
                onClose();
                return;
              }
              mutation.mutate({ conversationId, messageId });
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
