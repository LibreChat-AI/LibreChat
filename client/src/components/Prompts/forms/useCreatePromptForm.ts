import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm, useWatch } from 'react-hook-form';
import { LocalStorageKeys, PermissionTypes, Permissions } from 'librechat-data-provider';
import type { PromptValues } from '../page/values';
import { usePromptGroupsContext } from '~/Providers';
import { useLocalize, useHasAccess } from '~/hooks';
import { useCreatePrompt } from '~/data-provider';
import { EMPTY_VALUES } from '../page/values';

const lastCategory = () => {
  try {
    return localStorage.getItem(LocalStorageKeys.LAST_PROMPT_CATEGORY) ?? '';
  } catch {
    return '';
  }
};

/** The state and the save of the form that makes a prompt. */
export default function useCreatePromptForm({
  defaultValues = EMPTY_VALUES,
  onSuccess,
}: {
  defaultValues?: PromptValues;
  onSuccess?: (groupId: string) => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { hasAccess: hasUseAccess } = usePromptGroupsContext() ?? {};
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.CREATE,
  });
  const hasAccess = hasUseAccess && hasCreateAccess;

  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout>;
    if (!hasAccess && !onSuccess) {
      timeoutId = setTimeout(() => {
        navigate('/c/new');
      }, 1000);
    }
    return () => {
      clearTimeout(timeoutId);
    };
  }, [hasAccess, navigate, onSuccess]);

  const formRef = useRef<HTMLFormElement>(null);
  /** What to do once a save started from the leave prompt has created the prompt. */
  const afterCreate = useRef<(() => void) | null>(null);

  const methods = useForm<PromptValues>({
    defaultValues: { ...defaultValues, category: defaultValues.category || lastCategory() },
    mode: 'onChange',
  });

  const [name, text] = useWatch({ control: methods.control, name: ['name', 'prompt'] });
  const canCreate = name.trim() !== '' && text.trim() !== '';

  const createPromptMutation = useCreatePrompt({
    onSuccess: (response) => {
      const groupId = response.prompt.groupId;
      const leave = afterCreate.current;
      afterCreate.current = null;
      if (onSuccess && groupId) {
        onSuccess(groupId);
      } else {
        navigate(`/prompts/${groupId}`, { replace: true });
      }
      leave?.();
    },
    onError: () => {
      afterCreate.current = null;
    },
  });
  const isCreating = createPromptMutation.isLoading;

  const onSubmit = (data: PromptValues) => {
    if (isCreating) {
      return;
    }
    const group: { name: string; category: string; oneliner?: string; command?: string } = {
      name: data.name.trim(),
      category: data.category,
    };
    if (data.oneliner.length > 0) {
      group.oneliner = data.oneliner;
    }
    if (data.command.length > 0) {
      group.command = data.command;
    }
    createPromptMutation.mutate({ prompt: { type: 'text', prompt: data.prompt }, group });
  };

  /** Creates the prompt, then calls back; a form that does not validate or a request that
   *  fails keeps the draft open and drops the callback. */
  const saveThen = (leave: () => void) => {
    afterCreate.current = leave;
    formRef.current?.requestSubmit();
  };

  return {
    methods,
    formRef,
    saveThen,
    hasAccess: hasAccess === true,
    isCreating,
    canCreate,
    localize,
    submit: methods.handleSubmit(onSubmit, () => {
      afterCreate.current = null;
    }),
  };
}
