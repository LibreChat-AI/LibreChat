import { useId, useMemo, useState } from 'react';
import { CircleStop } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { QueryKeys } from 'librechat-data-provider';
import {
  Button,
  Spinner,
  OGDialog,
  Skeleton,
  ErrorCard,
  IconButton,
  SectionIcons,
  TooltipAnchor,
  OGDialogClose,
  OGDialogTitle,
  labelVariants,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  useToastContext,
  OGDialogDescription,
} from '@librechat/client';
import type { TChatProject, TProjectChatListItem } from 'librechat-data-provider';
import { projectRights, useProjectChatsQuery, useStopProjectChatMutation } from '~/data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { isPlainClick, projectChatPath } from './links';
import { OverflowTooltip } from '~/components/ui';
import { formatProjectAddedDate } from './format';

function StopDialog({
  projectId,
  chat,
  onClose,
}: {
  projectId: string;
  chat: TProjectChatListItem;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const stop = useStopProjectChatMutation();
  const confirm = () =>
    stop.mutate(
      { projectId, chatId: chat.chatId },
      {
        onSuccess: () => {
          showToast({ status: 'success', message: localize('com_ui_project_chat_stopped') });
          onClose();
        },
        onError: () =>
          showToast({ status: 'error', message: localize('com_ui_project_chat_stop_error') }),
      },
    );
  return (
    <OGDialog open={true} onOpenChange={(open) => !open && !stop.isLoading && onClose()}>
      <OGDialogContent role="alertdialog" showCloseButton={false} className="w-11/12 max-w-md">
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_project_chat_stop_title', {
              name: chat.title || localize('com_ui_untitled'),
            })}
          </OGDialogTitle>
          <OGDialogDescription>
            {localize(
              chat.mine ? 'com_ui_project_chat_stop_mine' : 'com_ui_project_chat_stop_theirs',
            )}
          </OGDialogDescription>
        </OGDialogHeader>
        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button type="button" variant="outline" disabled={stop.isLoading}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={stop.isLoading}
            aria-busy={stop.isLoading || undefined}
            onClick={confirm}
          >
            {stop.isLoading && <Spinner className="size-4" />}
            {localize('com_ui_project_chat_stop')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}

/** The chats members share with the project. Until there is one, only a project with members
 *  shows the section, to those who may share. */
export default function SharedChats({
  project,
  openChat,
}: {
  project: TChatProject;
  openChat?: (start: () => void) => void;
}) {
  const navigate = useNavigate();
  const id = useId();
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { canShareChats } = useProjectsAccess();
  const query = useProjectChatsQuery(project._id);
  const chatsKey = useMemo(() => [QueryKeys.projectChats, project._id] as const, [project._id]);
  const failure = useQueryFailure(query, project._id, chatsKey);
  const [stopping, setStopping] = useState<TProjectChatListItem | null>(null);
  const { chats, isPending, hasNextPage, isFetching, isFetchingNextPage, fetchNextPage } = query;

  const { canDelete: isOwner } = projectRights(project);
  const hasMembers = project.owner != null || (project.sharedWith ?? 0) > 0;
  const isEmpty = chats.length === 0;
  if (isEmpty && failure == null && !(hasMembers && (isPending || canShareChats))) {
    return null;
  }

  return (
    <section aria-labelledby={`${id}-heading`} className="mb-6 flex shrink-0 flex-col gap-2">
      <h2 id={`${id}-heading`} className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_project_chats_shared')}
      </h2>
      {isEmpty && isPending && failure == null && (
        <div role="status" aria-label={localize('com_ui_loading')} className="py-2">
          <Skeleton className="h-3.5 w-56 rounded" />
        </div>
      )}
      {isEmpty && !isPending && failure == null && (
        <p className="text-text-secondary text-sm">{localize('com_ui_project_chats_empty')}</p>
      )}
      {!isEmpty && (
        <div className="max-h-56 overflow-y-auto">
          <ul className="flex flex-col">
            {chats.map((chat) => {
              const title = chat.title || localize('com_ui_untitled');
              const date = formatProjectAddedDate(chat.updatedAt, i18n?.language || undefined);
              const author = chat.mine ? localize('com_ui_you') : chat.author;
              return (
                <li
                  key={chat.chatId}
                  className="hover:bg-surface-hover flex items-center rounded-lg transition-colors"
                >
                  <OverflowTooltip
                    description={title}
                    side="top"
                    render={
                      <GuardedLink
                        to={projectChatPath(project._id, chat.chatId)}
                        onClick={(event) => {
                          if (!openChat || !isPlainClick(event)) {
                            return;
                          }
                          event.preventDefault();
                          openChat(() => navigate(projectChatPath(project._id, chat.chatId)));
                        }}
                        className="focus-visible:ring-text-primary flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 font-normal no-underline focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
                      >
                        <SectionIcons.chats
                          className="text-text-secondary size-4 shrink-0"
                          aria-hidden="true"
                        />
                        <span
                          data-overflow-target=""
                          dir="auto"
                          className="text-text-primary min-w-0 flex-1 truncate text-sm"
                        >
                          {title}
                        </span>
                        {author !== '' && (
                          <span
                            dir="auto"
                            className="text-text-secondary max-w-[40%] shrink-0 truncate text-xs"
                          >
                            {author}
                          </span>
                        )}
                        {date && (
                          <time
                            dateTime={chat.updatedAt}
                            className="text-text-tertiary shrink-0 text-xs whitespace-nowrap tabular-nums"
                          >
                            {date.label}
                          </time>
                        )}
                      </GuardedLink>
                    }
                  />
                  {(chat.mine || isOwner) && (
                    <TooltipAnchor
                      description={localize('com_ui_project_chat_stop')}
                      render={
                        <IconButton
                          size="sm"
                          variant="row-action"
                          className="me-2"
                          label={localize('com_ui_project_chat_stop_name', { name: title })}
                          onClick={() => setStopping(chat)}
                        >
                          <CircleStop className="size-4" aria-hidden="true" />
                        </IconButton>
                      }
                    />
                  )}
                </li>
              );
            })}
          </ul>
          {hasNextPage && failure == null && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isFetching}
              onClick={() => void fetchNextPage({ cancelRefetch: false })}
            >
              {isFetchingNextPage && <Spinner className="size-4" />}
              {localize('com_ui_load_more')}
            </Button>
          )}
        </div>
      )}
      {failure != null && (
        <ErrorCard
          message={localize('com_ui_project_chats_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {stopping && (
        <StopDialog projectId={project._id} chat={stopping} onClose={() => setStopping(null)} />
      )}
    </section>
  );
}
