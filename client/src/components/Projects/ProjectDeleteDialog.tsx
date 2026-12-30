import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ResourceType } from 'librechat-data-provider';
import { useNavigate, useLocation } from 'react-router-dom';
import { useGetResourcePermissionsQuery } from 'librechat-data-provider/react-query';
import {
  cn,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useDeleteProjectMutation, useProjectChatsQuery } from '~/data-provider';
import { PROJECTS_PATH, projectIdFromPath } from './links';
import { NotificationSeverity } from '~/common';
import { formatProjectCount } from './format';
import { restoreDialogFocus } from './focus';
import { useLocalize } from '~/hooks';

type ProjectDeleteDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  triggerRef?: RefObject<HTMLElement | null>;
  fallbackTriggerRef?: RefObject<HTMLElement | null>;
  deletedFallbackRef?: RefObject<HTMLElement | null>;
  onDeleted?: () => void;
};

export default function ProjectDeleteDialog({
  open,
  onOpenChange,
  project,
  triggerRef,
  fallbackTriggerRef,
  deletedFallbackRef,
  onDeleted,
}: ProjectDeleteDialogProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const navigate = useNavigate();
  const location = useLocation();
  const deleteProject = useDeleteProjectMutation();
  const { showToast } = useToastContext();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const deletedRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const isPending = deleteProject.isLoading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      deletedRef.current = false;
    } else {
      restoreFocusRef.current = false;
      return;
    }
    if (!isPending && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      confirmRef.current?.focus();
    }
  }, [isPending, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isPending) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const confirmDelete = () => {
    if (isPending) {
      return;
    }
    restoreFocusRef.current = false;
    deleteProject.mutate(project._id, {
      onSuccess: () => {
        if (!mountedRef.current) {
          return;
        }
        deletedRef.current = true;
        onOpenChange(false);
        onDeleted?.();
        if (projectIdFromPath(location.pathname) === project._id) {
          navigate(PROJECTS_PATH);
        }
      },
      onError: () => {
        restoreFocusRef.current = true;
        showToast({
          message: localize('com_ui_project_delete_error'),
          severity: NotificationSeverity.ERROR,
          showIcon: true,
        });
        if (mountedRef.current && confirmRef.current && !confirmRef.current.disabled) {
          restoreFocusRef.current = false;
          confirmRef.current.focus();
        }
      },
    });
  };

  const { data: access } = useGetResourcePermissionsQuery(ResourceType.PROJECT, project._id, {
    enabled: open,
    refetchOnMount: true,
  });
  /** The owner is always the first of them. */
  const isShared = access != null && (access.public === true || access.principals.length > 1);
  /** The owner's own: what members have in the project is not for the owner to know. */
  const chatCount = project.conversationCount ?? 0;
  let description: string;
  if (chatCount === 1) {
    description = localize('com_ui_project_delete_chats_stay_single');
  } else if (chatCount > 1) {
    description = localize('com_ui_project_delete_chats_stay', {
      replace: { count: formatProjectCount(chatCount, locale) },
    });
  } else {
    description = localize('com_ui_project_delete_chats_own_empty');
  }

  const shared = useProjectChatsQuery(project._id, open);
  /** Every shared chat is counted, or none: a first page or a failed request is no number. */
  const sharedCount =
    shared.isSuccess && !shared.isPending && !shared.hasNextPage ? shared.chats.length : null;
  let sharing: string | null = null;
  if (sharedCount === 1) {
    sharing = localize('com_ui_project_delete_sharing_ends_single');
  } else if (sharedCount != null && sharedCount > 1) {
    sharing = localize('com_ui_project_delete_sharing_ends', {
      replace: { count: formatProjectCount(sharedCount, locale) },
    });
  } else if (
    sharedCount == null &&
    (shared.isError || shared.chats.length > 0 || isShared || (project.sharedWith ?? 0) > 0)
  ) {
    sharing = localize('com_ui_project_delete_sharing_ends_unknown');
  }

  const deleteLabel = localize('com_ui_delete');

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        role="alertdialog"
        showCloseButton={false}
        className="w-11/12 max-w-md"
        onEscapeKeyDown={(event) => {
          if (isPending) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isPending) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) =>
          restoreDialogFocus(event, {
            deleted: deletedRef.current,
            triggerRef,
            fallbackTriggerRef,
            deletedFallbackRef,
          })
        }
        onClick={(event) => event.stopPropagation()}
      >
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_project_delete_title', { name: project.name })}
          </OGDialogTitle>
          <OGDialogDescription>
            {description}
            {sharing != null && <span className="mt-2 block">{sharing}</span>}
            {isShared && (
              <span className="mt-2 block">{localize('com_ui_project_delete_shared')}</span>
            )}
          </OGDialogDescription>
        </OGDialogHeader>
        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button
              type="button"
              variant="outline"
              aria-label={localize('com_ui_cancel')}
              disabled={isPending}
            >
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            ref={confirmRef}
            type="button"
            variant="destructive"
            disabled={isPending}
            aria-busy={isPending || undefined}
            aria-label={deleteLabel}
            onClick={confirmDelete}
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={isPending || undefined}
                className={cn('col-start-1 row-start-1', isPending && 'opacity-0')}
              >
                {deleteLabel}
              </span>
              {isPending && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
            </span>
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
