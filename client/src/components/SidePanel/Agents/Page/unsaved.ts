import isEqual from 'lodash/isEqual';
import { useFormContext, useFormState, useWatch } from 'react-hook-form';
import type { AgentForm } from '~/common';

/** Form values by field name. The form's own types differ between its watched values, its
 *  defaults and its dirty flags, and only the top-level field names matter here. */
type Fields = Readonly<{ [field: string]: unknown }>;

/** Form state that is not part of what gets stored. */
const IGNORED = new Set(['agent', 'conversation_starter_draft']);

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

/** The same answer, kept current for a component that shows it. */
export function useUnsaved(): boolean {
  const { control } = useFormContext<AgentForm>();
  const { dirtyFields, defaultValues } = useFormState({ control });
  const values = useWatch({ control });
  return hasUnsavedEdits(dirtyFields, values, defaultValues);
}
