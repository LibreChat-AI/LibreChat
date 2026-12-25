import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useForm, useWatch } from 'react-hook-form';
import { ResourceType, isUserEditableSkillSource } from 'librechat-data-provider';
import type { TSkill, TSkillWarning } from 'librechat-data-provider';
import type { SaveState } from '~/components/Workspace/Page/Status';
import type { SkillValues } from './values';
import { useCreateSkillMutation, useUpdateSkillMutation } from '~/data-provider';
import { useShareScopes, useLocalize, useSkillPermissions } from '~/hooks';
import { useSaveShortcut } from '~/components/Workspace/Page/guard';
import { rebaseForm } from '~/components/Workspace/Page/rebase';
import { EMPTY_VALUES, toPayload, toValues } from './values';
import { skillError } from './errors';

export const SKILL_FORM_ID = 'skill-form';

/** The state and the save of a skill's form, shared by its page and by the dialog it opens
 *  in beside the sidebar. */
export default function useSkillForm({
  skill,
  permissions,
  onOpen,
  onRefetch,
}: {
  skill?: TSkill;
  permissions: ReturnType<typeof useSkillPermissions>;
  /** Called with the id of a skill that has just been created, to show it in place of the
   *  empty form. */
  onOpen: (id: string) => void;
  onRefetch: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [params, setParams] = useSearchParams();
  const formRef = useRef<HTMLFormElement>(null);
  const afterSave = useRef<(() => void) | null>(null);
  const [warnings, setWarnings] = useState<TSkillWarning[] | null>(null);
  const hasShareAccess = useShareScopes(ResourceType.SKILL).canShare;

  const isNew = skill == null;
  const readOnly = !isNew && (!permissions.canEdit || !isUserEditableSkillSource(skill.source));
  const file = params.get('file');
  const openFile = file != null && file !== 'SKILL.md' && !isNew ? file : null;

  const values = useMemo(() => (skill ? toValues(skill) : undefined), [skill]);
  const methods = useForm<SkillValues>({
    defaultValues: values ?? EMPTY_VALUES,
    values,
    resetOptions: { keepDirtyValues: true },
    mode: 'onChange',
  });
  const {
    control,
    handleSubmit,
    reset,
    setError,
    formState: { isDirty, isValid, isSubmitted, errors },
  } = methods;
  const [name, description] = useWatch({ control, name: ['name', 'description'] });
  const filled = name.trim() !== '' && description.trim() !== '';

  const create = useCreateSkillMutation();
  const update = useUpdateSkillMutation();
  const saving = create.isLoading || update.isLoading;
  const failed = create.isError || update.isError;
  const invalid = isSubmitted && Object.keys(errors).length > 0;

  const fail = (error: unknown, creating: boolean) => {
    afterSave.current = null;
    const result = skillError(error, creating, localize);
    if (result.conflict) {
      showToast({ status: 'warning', message: localize('com_ui_skill_update_conflict') });
      update.reset();
      onRefetch();
      return;
    }
    if (result.fields.length > 0) {
      for (const [field, message] of result.fields) {
        setError(field, { message });
      }
      create.reset();
      update.reset();
      return;
    }
    showToast({ status: 'error', message: result.message });
  };

  const onSubmit = (data: SkillValues) => {
    if (saving || readOnly) {
      return;
    }
    if (skill) {
      if (!isDirty) {
        /* Nothing to persist: a queued leave still completes. */
        const leave = afterSave.current;
        afterSave.current = null;
        leave?.();
        return;
      }
      update.mutate(
        { id: skill._id, expectedVersion: skill.version, payload: toPayload(data, skill) },
        {
          onSuccess: (updated) => {
            showToast({
              status: updated.warnings?.length ? 'warning' : 'success',
              message: localize('com_ui_skill_updated'),
            });
            setWarnings(updated.warnings ?? null);
            const kept = rebaseForm(methods, data, toValues(updated));
            /* Edits made while the save ran are still unsaved; a queued close would lose them. */
            if (!kept) {
              afterSave.current?.();
            }
            afterSave.current = null;
          },
          onError: (error) => fail(error, false),
        },
      );
      return;
    }
    create.mutate(toPayload(data), {
      onSuccess: (created) => {
        showToast({
          status: created.warnings?.length ? 'warning' : 'success',
          message: localize('com_ui_skill_created'),
        });
        const kept = rebaseForm(methods, data, toValues(created));
        if (afterSave.current && !kept) {
          afterSave.current();
          afterSave.current = null;
          return;
        }
        afterSave.current = null;
        onOpen(created._id);
      },
      onError: (error) => fail(error, true),
    });
  };

  const submit = handleSubmit(onSubmit, () => {
    afterSave.current = null;
  });

  const saveThen = (leave: () => void) => {
    afterSave.current = leave;
    formRef.current?.requestSubmit();
  };

  useSaveShortcut(formRef, !readOnly);

  const setFile = (path: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (path == null) {
          next.delete('file');
        } else {
          next.set('file', path);
        }
        return next;
      },
      { replace: false },
    );

  let state: SaveState = 'saved';
  if (readOnly) {
    state = 'view';
  } else if (saving) {
    state = 'saving';
  } else if (failed) {
    state = 'failed';
  } else if (invalid) {
    state = 'invalid';
  } else if (isDirty) {
    state = 'unsaved';
  } else if (isNew) {
    state = 'new';
  }

  return {
    methods,
    formRef,
    formId: SKILL_FORM_ID,
    isNew,
    readOnly,
    /** Fields are off while a new skill is created: it reopens as the stored skill once it
     *  lands, so an edit typed meanwhile would be lost. */
    locked: readOnly || (isNew && create.isLoading),
    openFile,
    setFile,
    name,
    values,
    isDirty,
    saving,
    failed,
    state,
    warnings,
    submit,
    saveThen,
    reset: () => reset(values),
    dismissFailed: () => {
      create.reset();
      update.reset();
    },
    saveLabel: localize(isNew ? 'com_ui_create' : 'com_ui_save'),
    saveDisabled: !filled || (!isNew && !isDirty),
    valid: isValid,
    canShare: skill != null && hasShareAccess && permissions.canShare,
  };
}
