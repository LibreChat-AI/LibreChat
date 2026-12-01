import { useLayoutEffect, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Draft } from './Editor';

export type PlaygroundSession = {
  conversationId: string;
  editor?: {
    id: string;
    action: 'insert' | 'correct';
    original: Draft;
    draft: Draft;
    requestId: string;
    revision: string | null;
  };
  messageEdit?: { dirty: boolean };
  focusId?: string;
  leaving?: boolean;
  navigate?: () => void;
  saving?: boolean;
};

/** In-memory only. Route and account transitions release this conversation's editor. */
export const playgroundSession = atom<PlaygroundSession | null>(null);

export function hasUnsavedChanges(session?: PlaygroundSession | null): boolean {
  if (session?.messageEdit?.dirty) return true;
  const editor = session?.editor;
  return (
    !!editor &&
    (editor.original.role !== editor.draft.role || editor.original.text !== editor.draft.text)
  );
}

export const exitPlayground = atom(null, (get, set) => {
  const session = get(playgroundSession);
  if (!session || session.saving) return;
  if (hasUnsavedChanges(session)) {
    set(playgroundSession, { ...session, leaving: true });
    return;
  }
  set(playgroundSession, null);
});

export const activePlayground = atom((get) => get(playgroundSession)?.conversationId ?? null);

export const guardPlaygroundNavigation = atom(
  null,
  (get, set, destination: string | null | undefined, navigate: () => void) => {
    const session = get(playgroundSession);
    if (!session || session.conversationId === destination) return false;
    if (session.saving) return true;
    if (!hasUnsavedChanges(session)) return false;
    set(playgroundSession, { ...session, leaving: true, navigate });
    return true;
  },
);

/** Run a conversation-changing action only after the open draft has been released.
 * An action on a different sidebar row does not affect the editor. */
export const runPlaygroundAction = atom(
  null,
  (get, set, action: () => void, affected?: string | null) => {
    if (affected != null && get(playgroundSession)?.conversationId !== affected) {
      action();
      return false;
    }
    if (get(playgroundSession)?.saving) return false;
    if (set(guardPlaygroundNavigation, null, action)) return true;
    action();
    return false;
  },
);

export const playgroundEditing = atom((get) => {
  const session = get(playgroundSession);
  return !!(session?.editor || session?.messageEdit);
});

export function usePlaygroundMessageEdit(
  id: string | null | undefined,
  dirty: boolean,
  saving: boolean,
  close: (cancel: boolean) => void,
) {
  const active = useAtomValue(activePlayground);
  const set = useSetAtom(playgroundSession);
  const editing = !!id && active === id;
  const previous = useRef(editing);
  useLayoutEffect(() => {
    if (previous.current && !editing) close(true);
    previous.current = editing;
    if (!editing) return;
    set((s) => s && { ...s, saving, messageEdit: { dirty } });
    return () =>
      set((s) => (s?.conversationId === id ? { ...s, saving: false, messageEdit: undefined } : s));
  }, [editing, id, dirty, saving, set, close]);
  return editing;
}
