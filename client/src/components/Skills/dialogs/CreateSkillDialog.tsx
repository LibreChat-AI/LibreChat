import { useForm } from 'react-hook-form';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Input,
  Label,
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  TextareaAutosize,
  useToastContext,
} from '@librechat/client';
import {
  SKILL_NAME_PATTERN,
  SKILL_NAME_MAX_LENGTH,
  SKILL_BODY_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type { TSkill } from 'librechat-data-provider';
import type { FormEvent } from 'react';
import { useWorkspace } from '~/components/Workspace/presentation';
import { skillHref } from '~/components/Skills/utils/links';
import { useCreateSkillMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

interface CreateSkillDialogProps {
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  defaultName?: string;
  defaultDescription?: string;
  defaultBody?: string;
  /**
   * Called with the created skill instead of navigating to its page. Lets the
   * dialog be reused in-context (e.g. the agent-builder skill picker) so creating
   * a skill keeps the user in place rather than routing to `/skills/:id`.
   */
  onCreated?: (skill: TSkill) => void;
}

interface FormValues {
  name: string;
  description: string;
  body: string;
}

interface SkillValidationIssue {
  field: string;
  code: string;
}

/**
 * Minimal create-skill dialog matching Claude.ai's "Write skill instructions"
 * modal: name, description, instructions. No category, no invocation mode.
 */
export default function CreateSkillDialog({
  isOpen,
  setIsOpen,
  defaultName = '',
  defaultDescription = '',
  defaultBody = '',
  onCreated,
}: CreateSkillDialogProps) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const { showToast } = useToastContext();

  const {
    register,
    handleSubmit,
    reset,
    formState: { isValid, isSubmitting, errors },
  } = useForm<FormValues>({
    defaultValues: { name: defaultName, description: defaultDescription, body: defaultBody },
    mode: 'onChange',
  });

  const createSkill = useCreateSkillMutation({
    onSuccess: (skill) => {
      showToast({ status: 'success', message: localize('com_ui_skill_created') });
      setIsOpen(false);
      reset();
      if (onCreated) {
        onCreated(skill);
        return;
      }
      navigate(skillHref(workspace, skill._id, null, search));
    },
    onError: (error: unknown) => {
      const response = (
        error as {
          response?: {
            status?: number;
            data?: { error?: string; message?: string; issues?: SkillValidationIssue[] };
          };
        }
      )?.response;
      const getIssueMessage = ({ field, code }: SkillValidationIssue) => {
        if (field === 'name' && code === 'REQUIRED') {
          return localize('com_ui_skill_name_required');
        }
        if (field === 'name' && code === 'TOO_LONG') {
          return localize('com_ui_skill_name_too_long', { 0: SKILL_NAME_MAX_LENGTH });
        }
        if (field === 'name' && code === 'INVALID_FORMAT') {
          return localize('com_ui_skill_name_invalid');
        }
        if (field === 'name' && (code === 'RESERVED_PREFIX' || code === 'RESERVED_WORD')) {
          return localize('com_ui_skill_name_reserved');
        }
        if (field === 'description' && code === 'REQUIRED') {
          return localize('com_ui_skill_description_required');
        }
        if (field === 'description' && code === 'TOO_LONG') {
          return localize('com_ui_skill_description_too_long', {
            0: SKILL_DESCRIPTION_MAX_LENGTH,
          });
        }
        if (field === 'body' && code === 'TOO_LONG') {
          return localize('com_ui_skill_instructions_too_long', { 0: SKILL_BODY_MAX_LENGTH });
        }
        return localize('com_ui_skill_validation_error');
      };
      const data = response?.data;
      let message = data?.message || localize('com_ui_skill_create_error');
      if (response?.status === 409) {
        message = localize('com_ui_skill_name_exists');
      }
      if (data?.issues?.length) {
        message = data.issues.map(getIssueMessage).join('; ');
      }
      showToast({ status: 'error', message });
    },
  });

  const onSubmit = (data: FormValues) => {
    if (createSkill.isLoading) {
      return;
    }
    createSkill.mutate({
      name: data.name.trim(),
      description: data.description.trim(),
      body: data.body,
    });
  };

  const handleClose = () => {
    setIsOpen(false);
    reset();
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    /**
     * This dialog can be portaled from inside Agent Builder's form. React
     * events still bubble through the component tree across a portal, so an
     * unguarded submit also submits (and prematurely creates) the agent.
     */
    event.stopPropagation();
    return handleSubmit(onSubmit)(event);
  };

  const submitDisabled = !isValid || isSubmitting || createSkill.isLoading;

  return (
    <OGDialog open={isOpen} onOpenChange={setIsOpen}>
      <OGDialogContent className="w-11/12 max-w-5xl overflow-hidden" showCloseButton={false}>
        <form
          onSubmit={handleFormSubmit}
          className="flex max-h-[85vh] min-w-0 flex-col gap-3 overflow-y-auto p-1 sm:gap-4 sm:p-2"
        >
          {/* The dialog's title, so the dialog is announced and found by this name. */}
          <OGDialogTitle className="text-lg font-bold">
            {localize('com_ui_skill_create_title')}
          </OGDialogTitle>

          {/* Skill name */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="create-skill-name" variant="secondary" className="text-sm font-medium">
              {localize('com_ui_name')}
            </Label>
            <Input
              id="create-skill-name"
              placeholder={localize('com_ui_skill_name_placeholder')}
              aria-invalid={errors.name ? 'true' : 'false'}
              autoComplete="off"
              className="text-text-primary focus-visible:ring-ring-primary flex h-10 w-full rounded-xl"
              {...register('name', {
                required: localize('com_ui_skill_name_required'),
                pattern: {
                  value: SKILL_NAME_PATTERN,
                  message: localize('com_ui_skill_name_invalid'),
                },
                maxLength: {
                  value: SKILL_NAME_MAX_LENGTH,
                  message: localize('com_ui_skill_name_too_long', {
                    0: String(SKILL_NAME_MAX_LENGTH),
                  }),
                },
              })}
            />
            {errors.name && <p className="text-text-destructive text-xs">{errors.name.message}</p>}
          </div>

          {/* Description */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="create-skill-description"
              className="text-text-secondary text-sm font-medium"
            >
              {localize('com_ui_description')}
            </label>
            <TextareaAutosize
              variant="framed"
              focusOutline="hidden"
              id="create-skill-description"
              minRows={2}
              maxRows={4}
              placeholder={localize('com_ui_skill_description_placeholder')}
              aria-label={localize('com_ui_description')}
              aria-invalid={errors.description ? 'true' : 'false'}
              aria-describedby={errors.description ? 'create-skill-description-error' : undefined}
              className="w-full resize-none px-3 py-2 text-sm"
              {...register('description', {
                required: localize('com_ui_skill_description_required'),
                maxLength: {
                  value: SKILL_DESCRIPTION_MAX_LENGTH,
                  message: localize('com_ui_skill_description_too_long', {
                    0: String(SKILL_DESCRIPTION_MAX_LENGTH),
                  }),
                },
              })}
            />
            {errors.description && (
              <p
                id="create-skill-description-error"
                className="text-text-destructive mt-1 text-sm"
                role="alert"
              >
                {errors.description.message}
              </p>
            )}
          </div>

          {/* Instructions (body) */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="create-skill-body" className="text-text-secondary text-sm font-medium">
              {localize('com_ui_skill_instructions')}
            </label>
            <TextareaAutosize
              variant="framed"
              focusOutline="hidden"
              id="create-skill-body"
              minRows={6}
              maxRows={12}
              placeholder={localize('com_ui_skill_instructions_placeholder')}
              aria-label={localize('com_ui_skill_instructions')}
              className="w-full resize-none px-3 py-2 text-sm"
              {...register('body')}
            />
          </div>

          {/* Actions */}
          <div className="flex shrink-0 items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={handleClose}>
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="submit"
              variant="submit"
              disabled={submitDisabled}
              aria-busy={createSkill.isLoading}
            >
              {localize(createSkill.isLoading ? 'com_ui_creating' : 'com_ui_create')}
            </Button>
          </div>
        </form>
      </OGDialogContent>
    </OGDialog>
  );
}
