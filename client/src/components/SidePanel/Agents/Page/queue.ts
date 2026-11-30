import { useMemo, useCallback, useEffect, useRef } from 'react';
import type { FieldValues, UseFormWatch } from 'react-hook-form';

/**
 * Holds an action to run once the next save lands, such as leaving the editor or opening a
 * chat with what was just stored. The fields stay editable while a save runs, so an edit
 * typed meanwhile is not part of what was stored; the action is then dropped and the editor
 * stays open with that edit still unsaved.
 */
export default function useQueuedSave<T extends FieldValues>(watch: UseFormWatch<T>) {
  const action = useRef<((agentId: string) => void) | null>(null);
  const edited = useRef(false);

  /* Only an edit from a field reports a `change` type; the resets and values a save writes
     back do not, so they never count as a later edit. */
  useEffect(() => {
    const subscription = watch((_values, { type }) => {
      if (type === 'change' && action.current != null) {
        edited.current = true;
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  const queue = useCallback((next: (agentId: string) => void) => {
    action.current = next;
    edited.current = false;
  }, []);

  const drop = useCallback(() => {
    action.current = null;
    edited.current = false;
  }, []);

  const run = useCallback(
    (agentId: string | null | undefined) => {
      const next = action.current;
      const kept = edited.current;
      drop();
      if (next && agentId && !kept) {
        next(agentId);
      }
    },
    [drop],
  );

  return useMemo(() => ({ queue, drop, run }), [queue, drop, run]);
}
