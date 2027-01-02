import isEqual from 'lodash/isEqual';
import { Constants } from 'librechat-data-provider';
import { useFormContext, useFormState, useWatch } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';

/** Form values by field name. The form's own types differ between its watched values, its
 *  defaults and its dirty flags, and only the top-level field names matter here. */
type Fields = Readonly<{ [field: string]: unknown }>;

/** Form state that is not part of what gets stored. */
const IGNORED = new Set(['agent', 'conversation_starter_draft']);

/** The starters with the one still on the page's free line, or null when nothing there counts:
 *  only spaces, or a line that is gone because every starter is in use. */
export function withStarterDraft(form: {
  conversation_starters?: string[];
  conversation_starter_draft?: string;
}): string[] | null {
  const draft = form.conversation_starter_draft?.trim();
  const starters = form.conversation_starters ?? [];
  return draft && starters.length < Constants.MAX_CONVO_STARTERS ? [...starters, draft] : null;
}

const flagged = (value: unknown): boolean => {
  if (value === true) {
    return true;
  }
  if (value == null || typeof value !== 'object') {
    return false;
  }
  return Object.values(value).some(flagged);
};

/**
 * Whether the form holds edits the stored agent does not have.
 *
 * A dirty flag alone cannot answer that here: the reset that follows a save keeps dirty
 * values on purpose, so edits typed while the save was in flight survive it, and that
 * leaves the flags set on fields that now match what was stored. A flagged field only
 * counts while its value still differs from the value the form was last reset to.
 */
export function hasUnsavedEdits(
  dirtyFields: Fields | undefined,
  values: Fields,
  defaults: Fields | undefined,
): boolean {
  if (values.avatar_action === 'upload' || values.avatar_action === 'reset') {
    return true;
  }
  return Object.entries(dirtyFields ?? {}).some(([key, flag]) => {
    if (IGNORED.has(key) || !flagged(flag)) {
      return false;
    }
    return !isEqual(values[key] ?? null, defaults?.[key] ?? null);
  });
}

/** The same answer, kept current for a component that shows it. On a page it counts the starter
 *  still on the free line, which every save there stores. */
export function useUnsaved(): boolean {
  const page = useWorkspace();
  const { control } = useFormContext<AgentForm>();
  const { dirtyFields, defaultValues } = useFormState({ control });
  const values = useWatch({ control });
  return (
    (page && withStarterDraft(values) != null) ||
    hasUnsavedEdits(dirtyFields, values, defaultValues)
  );
}

/** Whether the form still holds exactly what the running save sent, so that moving on loses
 *  nothing. The stored agent kept beside the fields is not part of what was sent. */
export function useSending(sent?: Fields): boolean {
  const { control, getValues } = useFormContext<AgentForm>();
  useWatch({ control });
  if (sent == null) {
    return false;
  }
  return Object.entries(getValues()).every(
    ([key, value]) => key === 'agent' || isEqual(value ?? null, sent[key] ?? null),
  );
}
