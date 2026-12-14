import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useLocation } from 'react-router-dom';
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
import { PROJECTS_PATH, projectIdFromPath } from './links';
import { useDeleteProjectMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { formatProjectCount } from './format';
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

const isUsableTrigger = (element: HTMLElement | null | undefined): element is HTMLElement =>
  element != null &&
  element.isConnected &&
  element.closest('[hidden], [aria-hidden="true"], [data-leave], [role="menu"]:not([data-open])') ==
    null;

/** Restores focus on dialog close to the invoking trigger when still usable, falling back when
 *  its menu or action unmounted, or to the deletion fallback after a project is removed. */
export function restoreDialogFocus(
  event: Event,
  {
    deleted,
    triggerRef,
    fallbackTriggerRef,
    deletedFallbackRef,
  }: {
    deleted: boolean;
    triggerRef?: RefObject<HTMLElement | null>;
    fallbackTriggerRef?: RefObject<HTMLElement | null>;
    deletedFallbackRef?: RefObject<HTMLElement | null>;
  },
): void {
  if (deleted) {
    if (isUsableTrigger(deletedFallbackRef?.current)) {
      event.preventDefault();
      deletedFallbackRef.current.focus();
    }
    return;
  }
  let target: HTMLElement | null = null;
  if (isUsableTrigger(triggerRef?.current)) {
    target = triggerRef.current;
  } else if (isUsableTrigger(fallbackTriggerRef?.current)) {
    target = fallbackTriggerRef.current;
  }
  if (target) {
    event.preventDefault();
    target.focus();
  }
}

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

  const chatCount = project.conversationCount ?? 0;
  let description: string;
  if (chatCount === 1) {
    description = localize('com_ui_project_delete_chats_stay_single');
  } else if (chatCount > 1) {
    description = localize('com_ui_project_delete_chats_stay', {
      replace: { count: formatProjectCount(chatCount, locale) },
    });
  } else {
    description = localize('com_ui_project_delete_chats_stay_empty');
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
          <OGDialogDescription>{description}</OGDialogDescription>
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
