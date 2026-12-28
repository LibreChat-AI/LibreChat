import { useEffect, useId, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
} from 'librechat-data-provider';
import {
  TooltipAnchor,
  cn,
  Button,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  TrashIcon,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import { useGetStartupConfig, useUpdateProjectMutation } from '~/data-provider';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import { NotificationSeverity } from '~/common';
import { restoreDialogFocus } from './focus';
import ProjectFields from './ProjectFields';
import { useLocalize } from '~/hooks';

type ProjectSettingsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  initialField?: 'name' | 'description';
  showDelete?: boolean;
  onDeleted?: () => void;
  triggerRef?: ComponentProps<typeof OGDialog>['triggerRef'];
  fallbackTriggerRef?: ComponentProps<typeof OGDialog>['triggerRef'];
  deletedFallbackRef?: ComponentProps<typeof OGDialog>['triggerRef'];
};

type ProjectSettingsForm = {
  name: string;
  description: string;
};

/** Single settings dialog for a project: rename, edit description, and launch the nested
 *  delete confirmation. Replaces inline title editing and the three-dot menu. */
export default function ProjectSettingsDialog({
  open,
  onOpenChange,
  project,
  initialField = 'name',
  showDelete = true,
  onDeleted,
  triggerRef,
  fallbackTriggerRef,
  deletedFallbackRef,
}: ProjectSettingsDialogProps) {
  const localize = useLocalize();
  const formId = useId();
  const updateProject = useUpdateProjectMutation();
  const { data: startupConfig } = useGetStartupConfig();
  const descriptionLimit =
    startupConfig?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
  /** `maxDescriptionLength: 0` turns descriptions off: the field is gone and saves leave it be. */
  const hasDescription = descriptionLimit > 0;
  const { showToast } = useToastContext();
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const savingRef = useRef(false);
  const deletedRef = useRef(false);
  const syncedRef = useRef<{ open: boolean; projectId: string }>({
    open: false,
    projectId: project._id,
  });
  const isBusy = savingRef.current || updateProject.isLoading;

  const {
    register,
    handleSubmit,
    reset,
    setFocus,
    watch,
    formState: { errors },
  } = useForm<ProjectSettingsForm>({
    defaultValues: {
      name: project.name,
      description: project.description ?? '',
    },
  });

  useEffect(() => {
    if (!open) {
      syncedRef.current = { open: false, projectId: project._id };
      setIsDeleteOpen(false);
      return;
    }
    const reopened = !syncedRef.current.open || syncedRef.current.projectId !== project._id;
    syncedRef.current = { open: true, projectId: project._id };
    const nextValues = {
      name: project.name,
      description: project.description ?? '',
    };
    if (reopened) {
      deletedRef.current = false;
      reset(nextValues);
    } else {
      reset(nextValues, { keepDirtyValues: true, keepErrors: true });
    }
  }, [open, project._id, project.description, project.name, reset]);

  const nameRegistration = register('name', {
    validate: (value) => value.trim().length > 0 || localize('com_ui_field_required'),
    maxLength: {
      value: MAX_CHAT_PROJECT_NAME_LENGTH,
      message: localize('com_ui_field_max_length', {
        field: localize('com_ui_name'),
        length: MAX_CHAT_PROJECT_NAME_LENGTH,
      }),
    },
  });

  const storedDescription = project.description ?? '';

  /* A hidden or unchanged description keeps its stored value out of validation so renames still
   * succeed even if maxDescriptionLength was lowered below an existing project's description. */
  const descriptionRegistration = register('description', {
    disabled: !hasDescription,
    validate: (value) => {
      const next = value ?? '';
      if (next.length <= descriptionLimit || next.trim() === storedDescription.trim()) {
        return true;
      }
      return localize('com_ui_field_max_length', {
        field: localize('com_ui_description'),
        length: descriptionLimit,
      });
    },
  });

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (savingRef.current || updateProject.isLoading || isDeleteOpen)) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const onSubmit = ({ name, description }: ProjectSettingsForm) => {
    if (savingRef.current || updateProject.isLoading) {
      return;
    }
    const trimmedName = name.trim();
    const trimmedDescription = (description ?? '').trim();
    if (!trimmedName) {
      return;
    }

    const descriptionChanged = hasDescription && trimmedDescription !== storedDescription.trim();
    const isUnchanged = trimmedName === project.name && !descriptionChanged;
    if (isUnchanged) {
      onOpenChange(false);
      return;
    }

    savingRef.current = true;
    updateProject.mutate(
      {
        projectId: project._id,
        name: trimmedName,
        ...(descriptionChanged && { description: trimmedDescription }),
      },
      {
        onSuccess: () => {
          savingRef.current = false;
          onOpenChange(false);
        },
        onError: () => {
          savingRef.current = false;
          showToast({
            message: localize('com_ui_project_rename_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  };

  const saveLabel = localize('com_ui_save');

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_project_settings')}
        showCloseButton={false}
        cancelDisabled={isBusy}
        className="w-11/12 max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const field = initialField === 'description' && hasDescription ? 'description' : 'name';
          setFocus(field);
        }}
        onCloseAutoFocus={(event) =>
          restoreDialogFocus(event, {
            deleted: deletedRef.current,
            triggerRef,
            fallbackTriggerRef,
            deletedFallbackRef,
          })
        }
        onEscapeKeyDown={(event) => {
          if (savingRef.current || updateProject.isLoading || isDeleteOpen) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (savingRef.current || updateProject.isLoading || isDeleteOpen) {
            event.preventDefault();
          }
        }}
        main={
          <>
            <form
              id={formId}
              onSubmit={handleSubmit(onSubmit)}
              aria-busy={isBusy}
              className="flex flex-col gap-4"
            >
              <ProjectFields
                formId={formId}
                busy={isBusy}
                descriptionLimit={descriptionLimit}
                name={{ ...nameRegistration, required: true }}
                description={{
                  ...descriptionRegistration,
                  maxLength:
                    storedDescription.length > descriptionLimit ? undefined : descriptionLimit,
                }}
                nameError={errors.name?.message}
                descriptionError={errors.description?.message}
              />
            </form>

            {showDelete && (
              <ProjectDeleteDialog
                open={isDeleteOpen}
                onOpenChange={setIsDeleteOpen}
                project={project}
                triggerRef={deleteButtonRef}
                onDeleted={() => {
                  deletedRef.current = true;
                  onDeleted?.();
                  onOpenChange(false);
                }}
              />
            )}
          </>
        }
        leftButtons={
          showDelete ? (
            <TooltipAnchor
              description={localize('com_ui_delete_project_action')}
              render={
                <Button
                  ref={deleteButtonRef}
                  type="button"
                  variant="destructive-soft"
                  size="icon"
                  aria-label={localize('com_ui_delete_project_action')}
                  disabled={isBusy}
                  onClick={() => setIsDeleteOpen(true)}
                >
                  <TrashIcon aria-hidden="true" />
                </Button>
              }
            />
          ) : undefined
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={isBusy || watch('name').trim() === ''}
            aria-busy={isBusy || undefined}
            aria-label={saveLabel}
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={isBusy || undefined}
                className={cn('col-start-1 row-start-1', isBusy && 'opacity-0')}
              >
                {saveLabel}
              </span>
              {isBusy && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
            </span>
          </Button>
        }
      />
    </OGDialog>
  );
}
