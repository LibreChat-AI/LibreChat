import { useEffect, useId, useRef, useState } from 'react';
import {
  MAX_CHAT_PROJECT_NAME_LENGTH,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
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
import type { FormEvent, MutableRefObject, ReactNode } from 'react';
import type { TChatProject } from 'librechat-data-provider';
import { useCreateProjectMutation, useGetStartupConfig } from '~/data-provider';
import { getResponseErrorCode } from '~/utils/errors';
import { useLocalize } from '~/hooks';

type ProjectCreateDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (project: TChatProject) => void;
  children?: ReactNode;
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
};

export default function ProjectCreateDialog({
  open,
  onOpenChange,
  onCreated,
  children,
  triggerRef,
}: ProjectCreateDialogProps) {
  const localize = useLocalize();
  const formId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const createProject = useCreateProjectMutation();
  const { data: startupConfig } = useGetStartupConfig();
  const descriptionLimit =
    startupConfig?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
  const hasDescription = descriptionLimit > 0;
  const { showToast } = useToastContext();
  const isBusy = createProject.isLoading;

  useEffect(() => {
    if (!open) {
      return;
    }
    const frameId = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frameId);
  }, [open]);

  const resetForm = () => {
    setName('');
    setDescription('');
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isBusy) {
      return;
    }
    onOpenChange(nextOpen);
    if (!nextOpen) {
      resetForm();
    }
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || isBusy) {
      return;
    }

    try {
      const trimmedDescription = hasDescription ? description.trim() : '';
      const project = await createProject.mutateAsync({
        name: trimmedName,
        ...(trimmedDescription ? { description: trimmedDescription } : {}),
      });
      resetForm();
      onOpenChange(false);
      onCreated?.(project);
    } catch (error) {
      showToast({
        message: localize(
          getResponseErrorCode(error) === 'CHAT_PROJECT_LIMIT'
            ? 'com_ui_project_limit_reached'
            : 'com_ui_project_create_error',
        ),
        status: 'error',
      });
    }
  };

  const createLabel = localize('com_ui_create');

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      {children}
      <OGDialogTemplate
        title={localize('com_ui_new_project')}
        showCloseButton={false}
        cancelDisabled={isBusy}
        className="w-11/12 max-w-md"
        onEscapeKeyDown={(event) => {
          if (isBusy) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isBusy) {
            event.preventDefault();
          }
        }}
        main={
          <form
            id={formId}
            onSubmit={handleCreate}
            aria-busy={isBusy}
            className="flex flex-col gap-4"
          >
            <div className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)] items-center gap-x-4">
              <Label htmlFor={`${formId}-name`} className="text-sm font-normal">
                {localize('com_ui_name')}
              </Label>
              <Input
                id={`${formId}-name`}
                ref={inputRef}
                value={name}
                onChange={(event) => setName(event.target.value)}
                readOnly={isBusy}
                maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
                className="w-full min-w-0"
              />
            </div>
            <div
              className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)] items-start gap-x-4"
              hidden={!hasDescription}
            >
              <Label htmlFor={`${formId}-description`} className="mt-2 text-sm font-normal">
                {localize('com_ui_description')}
              </Label>
              <Textarea
                id={`${formId}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={localize('com_ui_optional_placeholder')}
                rows={3}
                readOnly={isBusy}
                maxLength={descriptionLimit}
                variant="transparent"
                className="min-h-[5rem] w-full min-w-0 resize-none"
              />
            </div>
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={!name.trim() || isBusy}
            aria-busy={isBusy || undefined}
            aria-label={createLabel}
            className="active:scale-[0.96]"
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={isBusy || undefined}
                className={cn('col-start-1 row-start-1', isBusy && 'opacity-0')}
              >
                {createLabel}
              </span>
              {isBusy && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
            </span>
          </Button>
        }
      />
    </OGDialog>
  );
}
