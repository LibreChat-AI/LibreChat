import { useLayoutEffect, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Draft } from './Editor';

export type PlaygroundSession = {
  conversationId: string;
  editor?: {
    id: string;
    original: Draft;
    draft: Draft;
    requestId: string;
    revision: string | null;
    /** Parent of the message the draft is attached to, kept for when that message is removed. */
    parent?: string | null;
    /** The draft was moved because the message it was attached to no longer exists. */
    detached?: boolean;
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

export const playgroundSaving = atom((get) => !!get(playgroundSession)?.saving);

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

type Anchor = { messageId: string; parentMessageId?: string | null };

/** Where a draft belongs once its anchor is gone: the removed message's surviving parent; else the
 *  child of the removed message on the branch the reader had selected; else the message next to
 *  it. `null` while the anchor still exists or nothing is left to attach to. */
export function reanchor(
  editor: NonNullable<PlaygroundSession['editor']>,
  previous: readonly Anchor[],
  messages: readonly Anchor[],
  selected = 0,
): Anchor | null {
  if (messages.some((message) => message.messageId === editor.id)) return null;
  const alive = new Map(messages.map((message) => [message.messageId, message]));
  const parent = editor.parent ? alive.get(editor.parent) : undefined;
  if (parent) return parent;
  const children = previous
    .filter((message) => message.parentMessageId === editor.id)
    .flatMap((message) => alive.get(message.messageId) ?? []);
  if (children.length) return children[Math.min(Math.max(selected, 0), children.length - 1)];
  const index = previous.findIndex((message) => message.messageId === editor.id);
  const before = previous.slice(0, Math.max(index, 0)).reverse();
  const after = previous.slice(index + 1);
  for (const message of [...before, ...after]) {
    const survivor = alive.get(message.messageId);
    if (survivor) return survivor;
  }
  return null;
}
