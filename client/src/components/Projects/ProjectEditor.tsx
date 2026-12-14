import { useEffect, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { Button, Input, Label, Spinner, Textarea, useToastContext } from '@librechat/client';
import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
} from 'librechat-data-provider';
import type { KeyboardEvent, MutableRefObject, RefObject } from 'react';
import type { TChatProject } from 'librechat-data-provider';
import { useUpdateProjectMutation, useGetStartupConfig } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

export const workspaceFocusEvent = 'focus-project-name';
const workspaceNameId = (projectId: string) => `workspace-project-${projectId}-name`;

export function workspaceNameInput(projectId: string) {
  return document.getElementById(workspaceNameId(projectId));
}

export type ProjectEditorProps = {
  project: TChatProject;
  onDone: () => void;
  layout?: 'workspace' | 'dialog';
  inputRef?: RefObject<HTMLInputElement>;
  initialField?: 'name' | 'description';
  /** A host that outlives the editor, such as a dialog, passes its own mutation so the
   *  save settles (and reports) even if the editor unmounts first. */
  updateProject?: ReturnType<typeof useUpdateProjectMutation>;
  /** Set from the moment a save is submitted until it settles; a host reads it to refuse
   *  dismissal before the mutation's own loading state has rendered. */
  savingRef?: MutableRefObject<boolean>;
};

type ProjectEditorForm = {
  name: string;
  description: string;
};

export default function ProjectEditor({
  project,
  onDone,
  layout = 'workspace',
  inputRef,
  initialField = 'name',
  updateProject: hostUpdateProject,
  savingRef,
}: ProjectEditorProps) {
  const localize = useLocalize();
  const ownUpdateProject = useUpdateProjectMutation();
  const updateProject = hostUpdateProject ?? ownUpdateProject;
  const { data: startupConfig } = useGetStartupConfig();
  const descriptionLimit =
    startupConfig?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
  /** `maxDescriptionLength: 0` turns descriptions off: the field is gone and saves leave it be. */
  const hasDescription = descriptionLimit > 0;
  const { showToast } = useToastContext();
  const ownSavingRef = useRef(false);
  const isSavingRef = savingRef ?? ownSavingRef;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const {
    register,
    handleSubmit,
    setFocus,
    formState: { errors },
  } = useForm<ProjectEditorForm>({
    defaultValues: {
      name: project.name,
      description: project.description ?? '',
    },
  });
  const nameRegistration = register('name', {
    validate: (value) => value.trim().length > 0 || localize('com_ui_field_required'),
    maxLength: {
      value: MAX_CHAT_PROJECT_NAME_LENGTH,
      message: localize('com_ui_field_max_length', {
        field: localize('com_ui_project_name'),
        length: MAX_CHAT_PROJECT_NAME_LENGTH,
      }),
    },
  });
  /* A hidden description keeps its stored value out of validation, so the name can still change. */
  const descriptionRegistration = register('description', {
    disabled: !hasDescription,
    maxLength: {
      value: descriptionLimit,
      message: localize('com_ui_field_max_length', {
        field: localize('com_ui_description'),
        length: descriptionLimit,
      }),
    },
  });
  const isBusy = updateProject.isLoading;
  const isWorkspace = layout === 'workspace';
  const labelClassName = isWorkspace ? 'sr-only' : undefined;
  const buttonSize = isWorkspace ? 'sm' : 'default';
  const nameId = isWorkspace ? workspaceNameId(project._id) : `project-editor-${project._id}-name`;
  const descriptionId = `project-editor-${project._id}-description`;
  const nameErrorId = `${nameId}-error`;
  const descriptionErrorId = `${descriptionId}-error`;

  useEffect(() => {
    const input = nameInputRef.current;
    if (!input) {
      return;
    }
    let observer: MutationObserver | undefined;
    const focus = (field: 'name' | 'description') => {
      observer?.disconnect();
      const pane = input.closest('[inert]');
      if (!pane) {
        setFocus(field);
        return;
      }
      // The mobile drawer keeps the workspace inert through its closing transition.
      observer = new MutationObserver(() => {
        if (!input.closest('[inert]')) {
          observer?.disconnect();
          setFocus(field);
        }
      });
      observer.observe(pane, { attributes: true, attributeFilter: ['inert'] });
    };
    const focusName = () => focus('name');
    input.addEventListener(workspaceFocusEvent, focusName);
    focus(initialField);
    return () => {
      input.removeEventListener(workspaceFocusEvent, focusName);
      observer?.disconnect();
    };
  }, [initialField, setFocus]);

  const assignNameRef = (node: HTMLInputElement | null) => {
    nameRegistration.ref(node);
    nameInputRef.current = node;
    if (inputRef) {
      (inputRef as MutableRefObject<HTMLInputElement | null>).current = node;
    }
  };

  const onSubmit = ({ name, description }: ProjectEditorForm) => {
    if (isSavingRef.current || updateProject.isLoading) {
      return;
    }

    const trimmedName = name.trim();
    const trimmedDescription = (description ?? '').trim();
    if (!trimmedName) {
      return;
    }

    const isUnchanged =
      trimmedName === project.name &&
      (!hasDescription || trimmedDescription === (project.description ?? '').trim());
    if (isUnchanged) {
      onDone();
      return;
    }

    isSavingRef.current = true;
    updateProject.mutate(
      {
        projectId: project._id,
        name: trimmedName,
        ...(hasDescription && { description: trimmedDescription }),
      },
      {
        onSuccess: () => {
          isSavingRef.current = false;
          onDone();
        },
        onError: () => {
          isSavingRef.current = false;
          showToast({
            message: localize('com_ui_project_rename_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!isSavingRef.current && !updateProject.isLoading) {
        onDone();
      }
    }
  };

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      onKeyDown={handleKeyDown}
      aria-busy={isBusy}
      className={cn('flex w-full min-w-0 flex-col', isWorkspace ? 'gap-4' : 'gap-3')}
    >
      <div
        className={cn(
          'min-w-0',
          isWorkspace
            ? 'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-3'
            : 'flex flex-col gap-4',
        )}
      >
        {isWorkspace ? (
          <span
            className="bg-surface-secondary text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-2xl"
            aria-hidden="true"
          >
            <ProjectIcon className="size-6" aria-hidden="true" />
          </span>
        ) : null}
        <div className={cn('w-full min-w-0', !isWorkspace && 'space-y-2')}>
          <Label htmlFor={nameId} className={labelClassName}>
            {localize('com_ui_project_name')}
          </Label>
          <Input
            {...nameRegistration}
            ref={assignNameRef}
            id={nameId}
            required
            readOnly={isBusy}
            maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
            aria-invalid={errors.name ? 'true' : 'false'}
            aria-describedby={errors.name ? nameErrorId : undefined}
            variant={isWorkspace ? 'title' : undefined}
            className="w-full max-w-full min-w-0 overflow-hidden wrap-anywhere"
          />
          {errors.name ? (
            <p id={nameErrorId} role="alert" className="text-text-destructive mt-1 text-xs">
              {errors.name.message}
            </p>
          ) : null}
        </div>
        <div
          className={cn('w-full min-w-0', isWorkspace ? 'col-span-2' : 'space-y-2')}
          hidden={!hasDescription}
        >
          <Label htmlFor={descriptionId} className={labelClassName}>
            {localize('com_ui_description')}{' '}
            <span className={cn(!isWorkspace && 'text-text-secondary font-normal')}>
              {localize('com_ui_optional')}
            </span>
          </Label>
          <Textarea
            {...descriptionRegistration}
            id={descriptionId}
            rows={3}
            readOnly={isBusy}
            maxLength={descriptionLimit}
            aria-invalid={errors.description ? 'true' : 'false'}
            aria-describedby={errors.description ? descriptionErrorId : undefined}
            variant="transparent"
            className={cn(
              'w-full max-w-full min-w-0 resize-none overflow-y-auto wrap-anywhere',
              isWorkspace ? 'h-24 max-h-32' : 'h-24 max-h-40',
            )}
          />
          {errors.description ? (
            <p id={descriptionErrorId} role="alert" className="text-text-destructive mt-1 text-xs">
              {errors.description.message}
            </p>
          ) : null}
        </div>
      </div>
      <div className={cn('flex min-w-0 justify-end', isWorkspace ? 'gap-2' : 'gap-4 pt-2')}>
        <Button
          type="button"
          variant="outline"
          size={buttonSize}
          onClick={onDone}
          disabled={isBusy}
        >
          {localize('com_ui_cancel')}
        </Button>
        <Button
          type="submit"
          variant="submit"
          size={buttonSize}
          disabled={isBusy}
          aria-label={localize('com_ui_save')}
        >
          {isBusy ? <Spinner className="size-4" /> : localize('com_ui_save')}
        </Button>
      </div>
    </form>
  );
}
