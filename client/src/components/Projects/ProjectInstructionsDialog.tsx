import { useEffect, useId, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH, QueryKeys } from 'librechat-data-provider';
import {
  cn,
  Button,
  InfoHoverCard,
  OGDialog,
  OGDialogClose,
  OGDialogContent,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
  Textarea,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useUpdateProjectMutation, useGetStartupConfig } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { formatProjectCount } from './format';
import { useLocalize } from '~/hooks';

type ProjectInstructionsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

type InstructionsForm = {
  instructions: string;
};

type ConflictError = { response?: { status?: number; data?: { code?: string } } };

const isProjectConflict = (error: unknown): boolean => {
  const { response } = (error ?? {}) as ConflictError;
  return response?.status === 409 && response.data?.code === 'CHAT_PROJECT_CONFLICT';
};

export default function ProjectInstructionsDialog({
  open,
  onOpenChange,
  project,
  triggerRef,
}: ProjectInstructionsDialogProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const formId = useId();
  const { data: startupConfig } = useGetStartupConfig();
  const instructionsLimit =
    startupConfig?.projects?.maxInstructionsLength ?? MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH;
  const queryClient = useQueryClient();
  const updateProject = useUpdateProjectMutation();
  const { showToast } = useToastContext();
  const dialogSessionRef = useRef(0);
  const wasOpenRef = useRef(open);
  const shownRef = useRef(project._id);
  /* What the draft was started from, which is what a save claims to replace. */
  const baseRef = useRef({
    text: project.instructions ?? '',
    revision: project.contextRevision,
  });
  const revisionRef = useRef(project.contextRevision);
  const conflictRef = useRef(false);
  revisionRef.current = project.contextRevision;
  const {
    register,
    handleSubmit,
    reset,
    watch,
    setFocus,
    getValues,
    /* Read so the form tracks which fields were typed in, which `keepDirtyValues` relies on. */
    formState: { dirtyFields: _dirtyFields },
  } = useForm<InstructionsForm>({
    defaultValues: { instructions: project.instructions ?? '' },
  });
  const instructions = watch('instructions');
  const isBusy = updateProject.isLoading;

  /* Opening, or moving to another project, starts from the stored text. While open, a newer copy
   * of the same project replaces it only if nothing was typed. A typed draft keeps the revision it
   * started from, so saving over a change made elsewhere is refused once before it can go through. */
  useEffect(() => {
    const opening = open && (!wasOpenRef.current || shownRef.current !== project._id);
    if (opening) {
      dialogSessionRef.current += 1;
    }
    wasOpenRef.current = open;
    shownRef.current = project._id;
    if (!open) {
      return;
    }
    const text = project.instructions ?? '';
    const { text: base } = baseRef.current;
    if (opening || conflictRef.current || text === base || getValues('instructions') === base) {
      baseRef.current = { text, revision: project.contextRevision };
      conflictRef.current = false;
    }
    reset({ instructions: text }, opening ? undefined : { keepDirtyValues: true });
  }, [open, project._id, project.instructions, project.contextRevision, getValues, reset]);

  const onSubmit = ({ instructions: value }: InstructionsForm) => {
    if (isBusy) {
      return;
    }

    const submittedSession = dialogSessionRef.current;
    const { revision } = baseRef.current;
    updateProject.mutate(
      {
        projectId: project._id,
        instructions: value.trim(),
        contextRevision: revision,
      },
      {
        onSuccess: () => {
          if (dialogSessionRef.current === submittedSession) {
            onOpenChange(false);
          }
        },
        onError: (error) => {
          if (isProjectConflict(error)) {
            /* The person is told now, so the next save is made against the newer copy. */
            if (revisionRef.current === revision) {
              conflictRef.current = true;
            } else {
              baseRef.current = { ...baseRef.current, revision: revisionRef.current };
            }
            void queryClient.invalidateQueries({
              queryKey: [QueryKeys.project, project._id],
              refetchType: 'all',
            });
            showToast({
              message: localize('com_ui_project_conflict_error'),
              severity: NotificationSeverity.ERROR,
              showIcon: true,
            });
            return;
          }
          showToast({
            message: localize('com_ui_project_instructions_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isBusy) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const saveLabel = localize('com_ui_save');

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        showCloseButton={false}
        className="w-11/12 max-w-xl"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          setFocus('instructions');
        }}
        onCloseAutoFocus={(event) => {
          if (triggerRef?.current) {
            event.preventDefault();
            triggerRef.current.focus();
          }
        }}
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
        onClick={(event) => event.stopPropagation()}
      >
        <OGDialogHeader>
          <div className="flex items-center gap-1.5">
            <OGDialogTitle>{localize('com_ui_project_instructions')}</OGDialogTitle>
            <InfoHoverCard
              text={localize('com_ui_project_instructions_help')}
              label={localize('com_ui_project_instructions_info')}
              disabled={isBusy}
            />
          </div>
        </OGDialogHeader>

        <form
          id={formId}
          onSubmit={handleSubmit(onSubmit)}
          aria-busy={isBusy}
          className="flex flex-col gap-2 py-1"
        >
          <Textarea
            id={`${formId}-instructions`}
            rows={10}
            maxLength={instructionsLimit}
            aria-label={localize('com_ui_project_instructions')}
            aria-describedby={`${formId}-instructions-help`}
            variant="document"
            className="h-[clamp(11rem,36dvh,22rem)] wrap-anywhere"
            readOnly={isBusy}
            {...register('instructions')}
          />
          <p id={`${formId}-instructions-help`} className="sr-only">
            {localize('com_ui_project_instructions_help')}
          </p>
          <p className="text-text-tertiary text-end text-xs tabular-nums" aria-live="polite">
            {formatProjectCount(instructions.length, locale)} /{' '}
            {formatProjectCount(instructionsLimit, locale)}
          </p>
        </form>

        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button
              type="button"
              variant="outline"
              aria-label={localize('com_ui_cancel')}
              disabled={isBusy}
            >
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={isBusy}
            aria-busy={isBusy || undefined}
            aria-label={isBusy ? localize('com_ui_saving') : saveLabel}
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={isBusy || undefined}
                className={cn('col-start-1 row-start-1', isBusy && 'opacity-0')}
              >
                {saveLabel}
              </span>
              {isBusy && (
                <Spinner size={16} className="col-start-1 row-start-1 size-4" aria-hidden="true" />
              )}
            </span>
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
