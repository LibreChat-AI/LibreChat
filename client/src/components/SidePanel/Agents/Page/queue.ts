import { useMemo, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { FieldValues, UseFormWatch } from 'react-hook-form';

/**
 * Holds an action to run once the next save lands, such as leaving the editor or opening a
 * chat with what was just stored. The fields stay editable while a save runs, so an edit
 * typed meanwhile is not part of what was stored; the action is then dropped and the editor
 * stays open with that edit still unsaved.
 */
export default function useQueuedSave<T extends FieldValues>(
  watch: UseFormWatch<T>,
  selection?: string | null,
) {
  const action = useRef<{ run: (id: string) => void; cancel?: () => void } | null>(null);
  const owner = useRef(selection);
  const created = useRef<string>();
  // Mutation observers can receive new callbacks during a save. Associate each
  // request with the selection that started it, including a return to the same id.
  const generation = useRef(0);
  const busy = useRef(false);
  const requests = useRef(new WeakMap<object, number>());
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

  const drop = useCallback(() => {
    const next = action.current;
    action.current = null;
    next?.cancel?.();
  }, []);

  const invalidate = useCallback(() => {
    generation.current++;
    busy.current = false;
    drop();
  }, [drop]);

  useLayoutEffect(() => invalidate, [invalidate]);

  useLayoutEffect(() => {
    if (selection !== owner.current && (created.current == null || selection !== created.current)) {
      invalidate();
    }
    created.current = undefined;
    owner.current = selection;
  }, [selection, invalidate]);

  // Acquire before form validation. A late completion cannot release a newer selection.
  const acquire = useCallback(() => {
    if (busy.current) return;
    busy.current = true;
    const owner = generation.current;
    const active = () => generation.current === owner;
    return {
      active,
      release() {
        if (!active()) return;
        busy.current = false;
        drop();
      },
    };
  }, [drop]);

  const begin = useCallback((request: object) => {
    requests.current.set(request, generation.current);
  }, []);
  const current = useCallback(
    (request: object) => requests.current.get(request) === generation.current,
    [],
  );

  const queue = useCallback((run: (id: string) => void, cancel?: () => void) => {
    action.current = { run, cancel };
    edited.current = false;
  }, []);

  const land = useCallback(
    (newId?: string) => {
      created.current = newId;
      hush();
    },
    [hush],
  );

  const run = useCallback(
    (agentId: string | null | undefined, stay?: () => void) => {
      if (!agentId || edited.current || !action.current) {
        drop();
        stay?.();
        return;
      }
      const next = action.current;
      action.current = null;
      next.run(agentId);
    },
    [drop],
  );

  /** For the save's own later write-backs, such as the avatar it stored after an upload:
   *  what is written in the rest of this tick is not an edit. */
  const quietly = hush;

  return useMemo(
    () => ({
      acquire,
      queue,
      land,
      quietly,
      drop,
      run,
      begin,
      current,
      pending: () => action.current != null,
    }),
    [acquire, queue, land, quietly, drop, run, begin, current],
  );
}
