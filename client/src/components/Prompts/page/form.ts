import { useEffect, useMemo, useRef, useState } from 'react';
import { useToastContext } from '@librechat/client';
import { useForm, useWatch } from 'react-hook-form';
import type { TCreatePrompt, TPromptGroup } from 'librechat-data-provider';
import type usePromptGroupPermissions from '~/hooks/Prompts/usePromptGroupPermissions';
import type { SaveState } from '~/components/Workspace/Page/Status';
import type { PromptValues } from './values';
import {
  useGetPrompts,
  useAddPromptToGroup,
  useUpdatePromptGroup,
  useMakePromptProduction,
} from '~/data-provider';
import { extractUniqueVariables, getPromptMutationErrorKey } from '~/utils';
import { useSaveShortcut } from '~/components/Workspace/Page/guard';
import { EMPTY_VALUES, groupChanges, toValues } from './values';
import { rebaseForm } from '~/components/Workspace/Page/rebase';
import { useLocalize, usePromptContent } from '~/hooks';

export const PROMPT_FORM_ID = 'prompt-form';

/** The state and the save of a stored prompt's form, shared by its page and by the dialog it
 *  opens in beside the sidebar. */
export default function usePromptForm({
  group,
  permissions,
  alwaysMakeProd,
}: {
  group: TPromptGroup;
  permissions: ReturnType<typeof usePromptGroupPermissions>;
  /** Whether a saved revision becomes the production one; the host reads the preference. */
  alwaysMakeProd: boolean;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const formRef = useRef<HTMLFormElement>(null);
  const afterSave = useRef<(() => void) | null>(null);
  /** A revision that was created but not yet made production. A retry finishes this step
   *  instead of creating another revision, which the form would not offer: the new text is
   *  already the newest version's. Moving on from that failure drops it, so a later save
   *  cannot make the revision live unasked. */
  const pendingDeploy = useRef<{ id: string; prompt: string } | null>(null);
  /** Whether a version was deployed by hand since the running save began, which leaves the
   *  revision it is creating out of production. */
  const deployedByHand = useRef(false);
  /** The text of a version opened since the running save began: the editor is measured
   *  against that version, not against the text being saved. */
  const opened = useRef<string | null>(null);
  /** The version open in the editor, by id: a refetch can add or drop a version, which would
   *  move an index to a different one. `null` follows the newest. */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const groupId = group._id ?? '';
  const readOnly = !permissions.canEdit || permissions.isExternal;

  const content = usePromptContent(group, { enabled: readOnly });
  const promptsQuery = useGetPrompts({ groupId }, { enabled: !readOnly && groupId !== '' });
  /** The server can answer a failed read with a 200 and an error object instead of a list:
   *  only a list counts, and anything else reads as a failed load. */
  const listed = Array.isArray(promptsQuery.data);
  const prompts = useMemo(
    () => (Array.isArray(promptsQuery.data) ? promptsQuery.data : []),
    [promptsQuery.data],
  );
  /* A version deleted meanwhile falls back to the newest. */
  const found =
    selectedId == null ? -1 : prompts.findIndex((version) => version._id === selectedId);
  const selectionIndex = found >= 0 ? found : 0;
  const selected = prompts[selectionIndex];
  const setSelectionIndex = (index: number) => setSelectedId(prompts[index]?._id ?? null);
  const loadingText = readOnly ? content.isLoading : promptsQuery.isLoading;
  /** The versions could not be read and none are cached: the editor has no text to start from,
   *  and a save could not tell an edit from the stored text, so it waits for a retry. */
  const versionsFailed =
    !readOnly &&
    prompts.length === 0 &&
    (promptsQuery.isError || (promptsQuery.isSuccess && !listed));

  const values = useMemo(
    () => toValues(group, readOnly ? { prompt: content.text } : selected),
    [group, readOnly, content.text, selected],
  );
  const methods = useForm<PromptValues>({
    defaultValues: values ?? EMPTY_VALUES,
    values,
    resetOptions: { keepDirtyValues: true },
    mode: 'onChange',
  });
  const {
    control,
    handleSubmit,
    getValues,
    reset,
    resetField,
    formState: { isDirty, isSubmitted, errors },
  } = methods;
  const invalid = isSubmitted && Object.keys(errors).length > 0;

  const updateGroup = useUpdatePromptGroup();
  const addPrompt = useAddPromptToGroup();
  const makeProduction = useMakePromptProduction();

  const onSubmit = async (data: PromptValues) => {
    if (saving || readOnly) {
      return;
    }
    const changes = groupChanges(data, group);
    const textChanged = selected != null && data.prompt !== selected.prompt;
    /* A retry finishes only the revision the editor still shows: one picked away from or
       deleted since its deployment failed stays as it is. */
    if (pendingDeploy.current?.id !== selected?._id) {
      pendingDeploy.current = null;
    }
    if (!textChanged && Object.keys(changes).length === 0 && pendingDeploy.current == null) {
      /* Nothing to persist, such as edits that normalise away: no failure is left to retry, and
         a queued leave still completes. */
      setFailed(false);
      const leave = afterSave.current;
      afterSave.current = null;
      leave?.();
      return;
    }
    setSaving(true);
    setFailed(false);
    deployedByHand.current = false;
    opened.current = null;
    let abandoned = false;
    try {
      if (Object.keys(changes).length > 0) {
        await updateGroup.mutateAsync({ id: groupId, payload: changes });
      }
      if (textChanged) {
        const payload: TCreatePrompt = {
          prompt: { type: selected.type ?? 'text', groupId, prompt: data.prompt },
        };
        const created = await addPrompt.mutateAsync({ ...payload, groupId });
        setSelectedId(created.prompt._id ?? null);
        opened.current = null;
        /* The text is stored from here on, so only an edit made meanwhile is unsaved. */
        if (getValues('prompt') === data.prompt) {
          resetField('prompt', { defaultValue: data.prompt });
        }
        /* A newer revision replaces one still waiting, whether or not it deploys itself. */
        pendingDeploy.current =
          alwaysMakeProd && !deployedByHand.current && created.prompt._id != null
            ? { id: created.prompt._id, prompt: created.prompt.prompt }
            : null;
      }
      if (pendingDeploy.current != null) {
        const { id, prompt } = pendingDeploy.current;
        try {
          await makeProduction.mutateAsync({ id, groupId, productionPrompt: { prompt } });
        } catch (error) {
          /* A version deployed by hand meanwhile replaces this one, so nothing is left undone. */
          if (!deployedByHand.current) {
            /* Given up for another version meanwhile: the error shows, with no retry to offer. */
            abandoned = pendingDeploy.current == null;
            throw error;
          }
        }
        pendingDeploy.current = null;
      }
      const submitted = { ...data, prompt: opened.current ?? data.prompt };
      const kept = rebaseForm(methods, submitted, { ...submitted, name: data.name.trim() });
      showToast({ status: 'success', message: localize('com_ui_prompt_saved') });
      /* Edits made while the save ran are still unsaved; a queued close would lose them. */
      if (!kept) {
        afterSave.current?.();
      }
    } catch (error) {
      setFailed(!abandoned);
      showToast({
        status: 'error',
        message: localize(getPromptMutationErrorKey(error, 'com_ui_prompt_update_error')),
      });
    } finally {
      afterSave.current = null;
      setSaving(false);
    }
  };

  const saveThen = (leave: () => void) => {
    afterSave.current = leave;
    formRef.current?.requestSubmit();
  };

  useSaveShortcut(formRef, !readOnly);

  /* A deleted version takes the failure of its own deployment with it. */
  useEffect(() => {
    const pending = pendingDeploy.current;
    if (!failed || pending == null || prompts.length === 0) {
      return;
    }
    if (!prompts.some((version) => version._id === pending.id)) {
      pendingDeploy.current = null;
      setFailed(false);
    }
  }, [failed, prompts]);

  /** Gives up the retry of a failed deployment, and the message that offers it. */
  const dropDeploy = () => {
    if (pendingDeploy.current == null) {
      return;
    }
    pendingDeploy.current = null;
    setFailed(false);
  };

  const open = (index: number) => {
    setSelectionIndex(index);
    const version = prompts[index];
    if (version != null) {
      resetField('prompt', { defaultValue: version.prompt });
      opened.current = version.prompt;
    }
    if (version?._id !== pendingDeploy.current?.id) {
      dropDeploy();
    }
  };
  /** A version picked while the text holds unsaved edits, waiting for the person to agree
   *  to replace them. */
  /** Held by id: a refetch can add or drop a version before the person answers. */
  const [replacing, setReplacing] = useState<string | null>(null);
  const onSelect = (index: number) => {
    const version = prompts[index];
    const unsaved = methods.getFieldState('prompt').isDirty;
    if (unsaved && version != null && version.prompt !== methods.getValues('prompt')) {
      setReplacing(version._id ?? null);
      return;
    }
    open(index);
  };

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
  }
  const [name, promptText] = useWatch({ control, name: ['name', 'prompt'] });
  const valid = (name ?? '').trim() !== '' && (promptText ?? '').trim() !== '';
  const hasVariables = useMemo(
    () => extractUniqueVariables(promptText ?? '').length > 0,
    [promptText],
  );

  return {
    methods,
    formRef,
    formId: PROMPT_FORM_ID,
    groupId,
    readOnly,
    content,
    promptsQuery,
    prompts,
    selected,
    selectionIndex,
    loadingText,
    versionsFailed,
    values,
    isDirty,
    saving,
    failed,
    state,
    hasVariables,
    valid,
    /* A failed validation keeps the editor open, so a close queued from the leave prompt must
       not fire on a later, ordinary save. */
    submit: handleSubmit(onSubmit, () => {
      afterSave.current = null;
    }),
    saveThen,
    onSelect,
    /** Asks before a picked version replaces unsaved text. */
    replace: {
      open: replacing != null,
      confirm: () => {
        /* A version deleted meanwhile is gone: the draft stays. */
        const index = prompts.findIndex((version) => version._id === replacing);
        if (index >= 0) {
          open(index);
        }
        setReplacing(null);
      },
      cancel: () => setReplacing(null),
    },
    setSelectionIndex,
    reset: () => reset(values),
    /** For a version the person deploys by hand: their choice of the live one stands. */
    deployByHand: () => {
      deployedByHand.current = true;
      dropDeploy();
    },
    dismissFailed: () => {
      pendingDeploy.current = null;
      setFailed(false);
    },
  };
}
