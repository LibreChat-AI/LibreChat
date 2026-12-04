import isEqual from 'lodash/isEqual';
import type { FieldValues, Path, PathValue, UseFormReturn } from 'react-hook-form';

/**
 * After a save lands, makes what the server stored the form's baseline while keeping every
 * field the user changed after submitting. Resetting to the stored values alone would drop
 * those later edits and mark the form clean, so closing it would not warn about them.
 *
 * Returns whether any later edit was kept, so a close queued with the save can wait for it.
 */
export function rebaseForm<T extends FieldValues>(
  methods: Pick<UseFormReturn<T>, 'getValues' | 'reset' | 'setValue'>,
  submitted: T,
  saved: T,
): boolean {
  const current = methods.getValues();
  methods.reset(saved);
  let kept = false;
  for (const key of Object.keys(current) as Array<Path<T>>) {
    const value = current[key as keyof T];
    if (!isEqual(value, submitted[key as keyof T])) {
      methods.setValue(key, value as PathValue<T, Path<T>>, { shouldDirty: true });
      kept = true;
    }
  }
  return kept;
}
