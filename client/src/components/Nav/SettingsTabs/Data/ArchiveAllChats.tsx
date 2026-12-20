import React, { useRef, useState } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { useIsMutating } from '@tanstack/react-query';
import {
  Constants,
  MutationKeys,
  dataService,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import {
  Label,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTrigger,
  useToastContext,
  OGDialogTemplate,
} from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import { playgroundSession, runPlaygroundAction } from '~/components/Chat/Playground/state';
import { useArchiveAllConversationsMutation, useGetStartupConfig } from '~/data-provider';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { isTemporaryConversation } from '~/utils';
import { NotificationSeverity } from '~/common';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

type SubmittedConversation = Pick<
  TConversation,
  'conversationId' | 'isArchived' | 'isTemporary' | 'expiredAt'
>;

const isSubmittedChatStillActive = (
  submittedConversation: SubmittedConversation | null,
  currentConversation: TConversation | null,
): submittedConversation is SubmittedConversation & { conversationId: string } =>
  submittedConversation != null &&
  submittedConversation.conversationId != null &&
  submittedConversation.conversationId !== Constants.NEW_CONVO &&
  submittedConversation.isArchived !== true &&
  !isTemporaryConversation(submittedConversation) &&
  currentConversation?.conversationId === submittedConversation.conversationId &&
  currentConversation?.isArchived !== true &&
  !isTemporaryConversation(currentConversation);

export const ArchiveAllChats = () => {
  const localize = useLocalize();
  const run = useSetAtom(runPlaygroundAction);
  const saving = useAtomValue(playgroundSession)?.saving;
  const [open, setOpen] = useState(false);
  const submittedConversationRef = useRef<SubmittedConversation | null>(null);
  const getConversation = useGetConversation();
  const { startNewChat } = useNewChat();
  const { showToast } = useToastContext();
  const { data: startupConfig } = useGetStartupConfig();
  /** Archiving turns every chat temporary when the administrator enforces it, so the chats leave
   * Archived chats and expire instead of staying there. */
  const isEnforced = isForcedTemporaryRetention(startupConfig?.interface?.retentionMode);
  const pendingArchives = useIsMutating({
    mutationKey: [MutationKeys.archiveAllConversations],
  });

  const archiveAllMutation = useArchiveAllConversationsMutation({
    onSuccess: () => {
      const submittedConversation = submittedConversationRef.current;
      const currentConversation = getConversation();
      submittedConversationRef.current = null;
      if (isSubmittedChatStillActive(submittedConversation, currentConversation)) {
        startNewChat();
      }
      showToast({
        message: localize('com_ui_archive_all_success'),
        severity: NotificationSeverity.SUCCESS,
        showIcon: true,
      });
    },
    onError: async () => {
      const submittedConversation = submittedConversationRef.current;
      const currentConversation = getConversation();
      submittedConversationRef.current = null;
      showToast({
        message: localize('com_ui_archive_all_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
      if (!isSubmittedChatStillActive(submittedConversation, currentConversation)) {
        return;
      }
      try {
        const persistedConversation = await dataService.getConversationById(
          submittedConversation.conversationId,
        );
        if (
          persistedConversation.isArchived === true &&
          isSubmittedChatStillActive(submittedConversation, getConversation())
        ) {
          startNewChat();
        }
      } catch {
        // Leave Recoil alone when we cannot confirm this chat was archived.
      }
    },
  });

  const archiveAllChats = () =>
    run(() => {
      const conversation = getConversation();
      submittedConversationRef.current = conversation?.conversationId
        ? {
            conversationId: conversation.conversationId,
            isArchived: conversation.isArchived,
            isTemporary: conversation.isTemporary,
            expiredAt: conversation.expiredAt,
          }
        : null;
      archiveAllMutation.mutate();
    });

  const isArchivePending = archiveAllMutation.isLoading || pendingArchives > 0;

  return (
    <Row id="archive-all-chats-label" label={localize('com_nav_archive_all_chats')}>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTrigger asChild>
          <Button
            aria-labelledby="archive-all-chats-label"
            variant="outline"
            disabled={isArchivePending || saving}
            onClick={() => setOpen(true)}
          >
            {localize('com_ui_archive')}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_nav_confirm_archive_all')}
          className="max-w-[28.125rem]"
          main={
            <Label className="break-words">
              {localize(
                isEnforced
                  ? 'com_nav_archive_all_confirm_message_temporary'
                  : 'com_nav_archive_all_confirm_message',
              )}
            </Label>
          }
          selection={
            <OGDialogClose asChild>
              <Button
                aria-label={localize('com_ui_archive')}
                aria-busy={isArchivePending}
                disabled={isArchivePending || saving}
                variant="submit"
                className="border-none font-normal"
                onClick={archiveAllChats}
              >
                <span className="inline-grid place-items-center">
                  <span className={isArchivePending ? 'opacity-0' : undefined}>
                    {localize('com_ui_archive')}
                  </span>
                  {isArchivePending && <Spinner className="absolute size-4" aria-hidden="true" />}
                </span>
              </Button>
            </OGDialogClose>
          }
        />
      </OGDialog>
    </Row>
  );
};
