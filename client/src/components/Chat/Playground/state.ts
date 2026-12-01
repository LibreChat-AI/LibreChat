import { atom } from 'jotai';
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
  focusId?: string;
  focusEdit?: boolean;
  leaving?: boolean;
  navigate?: () => void;
  saving?: boolean;
};

/** In-memory only. Route and account transitions release this conversation's editor. */
export const playgroundSession = atom<PlaygroundSession | null>(null);

export function hasUnsavedChanges(editor: PlaygroundSession['editor']): boolean {
  return (
    !!editor &&
    (editor.original.role !== editor.draft.role || editor.original.text !== editor.draft.text)
  );
}

export const exitPlayground = atom(null, (get, set) => {
  const session = get(playgroundSession);
  if (!session || session.saving) return;
  const editor = session.editor;
  if (hasUnsavedChanges(editor)) {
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
    if (!hasUnsavedChanges(session.editor)) return false;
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

export const playgroundEditing = atom((get) => !!get(playgroundSession)?.editor);
