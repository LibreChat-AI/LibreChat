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
  /** Set once the save's own response arrives: what it writes back from then on is not an edit. */
  const landed = useRef(false);

  /* Typing reports a `change` and counts until the action runs, through any upload the save
     still waits on. A dialog that adds or removes a tool or skill writes with `setValue`,
     which looks like the save's own write-backs, so such writes count only until it lands.
     A reset names no field. */
  useEffect(() => {
    const subscription = watch((_values, { name, type }) => {
      if (name == null || action.current == null) {
        return;
      }
      if (type === 'change' || !landed.current) {
        edited.current = true;
      }
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  const queue = useCallback((next: (agentId: string) => void) => {
    action.current = next;
    edited.current = false;
    landed.current = false;
  }, []);

  /** Called first when the save's response arrives, before it writes anything back. */
  const land = useCallback(() => {
    landed.current = true;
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

  return useMemo(() => ({ queue, land, drop, run }), [queue, land, drop, run]);
}
