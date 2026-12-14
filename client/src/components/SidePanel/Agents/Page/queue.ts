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

  /** True for the rest of the tick a reset or a landed save runs in: the save writes what it
   *  stored back with `setValue` right then, and those writes are the save's, not edits. */
  const quiet = useRef(false);
  /** Ignores writes until the current tick ends. */
  const hush = useCallback(() => {
    quiet.current = true;
    queueMicrotask(() => {
      quiet.current = false;
    });
  }, []);

  /* Every update to a named field counts until the action runs, typed or written by a dialog
     that adds or removes a tool or skill. The save's own write-backs come in quiet ticks: a
     reset and what follows it, the tick the save lands in, and the avatar it stores later. */
  useEffect(() => {
    const subscription = watch((_values, { name }) => {
      if (action.current == null) {
        return;
      }
      if (name == null) {
        hush();
        return;
      }
      if (quiet.current) {
        return;
      }
      edited.current = true;
    });
    return () => subscription.unsubscribe();
  }, [hush, watch]);

  const queue = useCallback((next: (agentId: string) => void) => {
    action.current = next;
    edited.current = false;
  }, []);

  /** Called first when the save's response arrives, before it writes anything back. */
  const land = useCallback(() => {
    /* The save writes what it stored back in the same tick, before it waits on anything. */
    hush();
  }, [hush]);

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

  /** For the save's own later write-backs, such as the avatar it stored after an upload:
   *  what is written in the rest of this tick is not an edit. */
  const quietly = hush;

  return useMemo(() => ({ queue, land, quietly, drop, run }), [queue, land, quietly, drop, run]);
}
