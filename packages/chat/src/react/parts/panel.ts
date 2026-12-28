import { useCallback, useContext, useMemo, useState } from 'react';
import { atom, useAtom, useSetAtom } from 'jotai';
import type { PrimitiveAtom } from 'jotai';
import { ToolDisclosureKeyContext, useToolDisclosure } from './disclosure';
import { ReplyContext } from './memory';

/**
 * State of a panel inside a part, kept with the reply so that it stands as a person left it when
 * the part is built again. `name` tells it from the part's other panels. A panel drawn outside
 * any part, such as a row of files, is `whole`: its name is its own across the reply.
 */
export function usePanelState<T>(
  name: string,
  initial: T,
  whole: boolean = false,
): readonly [T, (next: T) => void] {
  const reply = useContext(ReplyContext);
  const part = useContext(ToolDisclosureKeyContext);
  const owned = part == null ? undefined : `${part}#${name}`;
  const key = whole ? name : owned;
  const [first] = useState(initial);
  const panel = useMemo(() => {
    const panels = key == null ? undefined : reply?.memory.panels;
    const kept = panels?.get(key as string) as PrimitiveAtom<{ value: T }> | undefined;
    if (kept != null) {
      return kept;
    }
    const created = atom<{ value: T }>({ value: first });
    panels?.set(key as string, created);
    return created;
  }, [reply, key, first]);
  const [state, setState] = useAtom(panel);
  const memory = reply?.memory;
  const set = useCallback(
    (value: T) => {
      memory?.keep();
      setState({ value });
    },
    [memory, setState],
  );
  return [state.value, set] as const;
}

/** Tells the reply that a panel of this part stands open or closed by a person's hand. An open
 *  one keeps what is around it in sight: its card stays open, and so does the group or phase the
 *  card joins. */
export function usePanelMark(name: string): (open: boolean) => void {
  const reply = useContext(ReplyContext);
  const part = useContext(ToolDisclosureKeyContext);
  const setCard = useSetAtom(useToolDisclosure());
  return useCallback(
    (open: boolean) => {
      if (part == null) {
        return;
      }
      reply?.memory.mark(part, name, open);
      if (open) {
        /** A card open on its own, as a sole call's is, would fold when a call joins it. */
        setCard((current) => current ?? true);
      }
    },
    [setCard, reply, part, name],
  );
}

/** {@link usePanelState} for a panel a person opens and closes. */
export function usePanelChoice(
  name: string,
  whole: boolean = false,
): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = usePanelState(name, false, whole);
  const mark = usePanelMark(name);
  const choose = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!whole) {
        mark(next);
      }
    },
    [setOpen, mark, whole],
  );
  return [open, choose] as const;
}
