import { useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  cn,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import { PROJECTS_PATH, projectIdFromPath } from './links';
import { useDeleteProjectMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

type ProjectDeleteDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  triggerRef?: ComponentProps<typeof OGDialog>['triggerRef'];
};

export default function ProjectDeleteDialog({
  open,
  onOpenChange,
  project,
  triggerRef,
}: ProjectDeleteDialogProps) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const location = useLocation();
  const deleteProject = useDeleteProjectMutation();
  const { showToast } = useToastContext();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const restoreFocusRef = useRef(false);
  const isPending = deleteProject.isLoading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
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
        onOpenChange(false);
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

  const deleteLabel = localize('com_ui_delete');

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        className="w-11/12 max-w-md grid-cols-1"
        showCloseButton={false}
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
      >
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_delete_project')}</OGDialogTitle>
        </OGDialogHeader>
        <div className="text-text-secondary min-w-0 text-sm wrap-anywhere">
          {localize('com_ui_delete_project_confirm', { name: project.name })}
        </div>
        <div className="flex flex-wrap justify-end gap-4 pt-4">
          <OGDialogClose asChild>
            <Button aria-label={localize('com_ui_cancel')} variant="outline" disabled={isPending}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            ref={confirmRef}
            variant="destructive"
            onClick={confirmDelete}
            disabled={isPending}
            aria-busy={isPending || undefined}
            aria-label={deleteLabel}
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
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
