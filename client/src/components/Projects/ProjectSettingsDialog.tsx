import { useEffect, useId, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
} from 'librechat-data-provider';
import {
  cn,
  Button,
  Input,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  Textarea,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import { useGetStartupConfig, useUpdateProjectMutation } from '~/data-provider';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import { NotificationSeverity } from '~/common';
import { restoreDialogFocus } from './focus';
import { useLocalize } from '~/hooks';

type ProjectSettingsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  initialField?: 'name' | 'description';
  showDelete?: boolean;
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

  const nameId = `${formId}-name`;
  const descriptionId = `${formId}-description`;
  const nameErrorId = `${nameId}-error`;
  const descriptionErrorId = `${descriptionId}-error`;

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
              <div className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)] items-center gap-x-4">
                <Label htmlFor={nameId} className="text-sm font-normal">
                  {localize('com_ui_name')}
                </Label>
                <div className="min-w-0">
                  <Input
                    {...nameRegistration}
                    id={nameId}
                    required
                    readOnly={isBusy}
                    maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
                    aria-invalid={errors.name ? 'true' : 'false'}
                    aria-describedby={errors.name ? nameErrorId : undefined}
                    className="w-full min-w-0"
                  />
                  {errors.name ? (
                    <p id={nameErrorId} role="alert" className="text-text-destructive mt-1 text-xs">
                      {errors.name.message}
                    </p>
                  ) : null}
                </div>
              </div>

              <div
                className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)] items-start gap-x-4"
                hidden={!hasDescription}
              >
                <Label htmlFor={descriptionId} className="mt-2 text-sm font-normal">
                  {localize('com_ui_description')}
                </Label>
                <div className="min-w-0">
                  <Textarea
                    {...descriptionRegistration}
                    id={descriptionId}
                    placeholder={localize('com_ui_optional_placeholder')}
                    rows={3}
                    readOnly={isBusy}
                    maxLength={
                      storedDescription.length > descriptionLimit ? undefined : descriptionLimit
                    }
                    aria-invalid={errors.description ? 'true' : 'false'}
                    aria-describedby={errors.description ? descriptionErrorId : undefined}
                    variant="transparent"
                    className="min-h-[5rem] w-full min-w-0 resize-none"
                  />
                  {errors.description ? (
                    <p
                      id={descriptionErrorId}
                      role="alert"
                      className="text-text-destructive mt-1 text-xs"
                    >
                      {errors.description.message}
                    </p>
                  ) : null}
                </div>
              </div>

              {showDelete && (
                <div className="flex items-center justify-between gap-4 pt-1">
                  <span className="text-text-primary text-sm">
                    {localize('com_ui_delete_project_action')}
                  </span>
                  <Button
                    ref={deleteButtonRef}
                    type="button"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => setIsDeleteOpen(true)}
                  >
                    {localize('com_ui_delete')}
                  </Button>
                </div>
              )}
            </form>

            {showDelete && (
              <ProjectDeleteDialog
                open={isDeleteOpen}
                onOpenChange={setIsDeleteOpen}
                project={project}
                triggerRef={deleteButtonRef}
                onDeleted={() => {
                  deletedRef.current = true;
                  onOpenChange(false);
                }}
              />
            )}
          </>
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={isBusy}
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
