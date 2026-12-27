import { useCallback } from 'react';
import { atom, useAtom } from 'jotai';
import type { TImageEdit, TImageEditShape } from 'librechat-data-provider';
import type { SetStateAction } from 'react';
import type { PrimitiveAtom } from 'jotai';
import type { AreaTurn } from '../core/area';

export type AreaTool = 'brush' | 'rect';

/** The editable drawing and text state of an area draft. */
export type AreaEditable = {
  shapes: TImageEditShape[];
  /** The drawing before each change, newest last. */
  past: TImageEditShape[][];
  future: TImageEditShape[][];
  text: string;
  tool: AreaTool;
  /** Brush diameter as a fraction of the picture's shorter side. */
  size: number;
};

/** What a person has drawn and typed for one picture, kept while the tab lives. */
export type AreaDraft = AreaEditable & {
  /** The message that asked for this edit, while its answer is awaited. */
  sentId: string | null;
  /** The message of an edit that failed on an area since redrawn, which the next send replaces. */
  replaces: string | null;
  /** The picture key (`messageId:fileId`) a sent entry belongs to. */
  picture?: string;
  /** Edits made after a failure, or marks kept on this branch after Stop/broken result, apart from `sent`. */
  changed?: AreaEditable;
};

/** Extracts only the editable drawing and text fields from an entry. */
export function editableOf(entry: AreaEditable): AreaEditable {
  return {
    shapes: entry.shapes,
    past: entry.past,
    future: entry.future,
    text: entry.text,
    tool: entry.tool,
    size: entry.size,
  };
}

export const EMPTY_AREA_DRAFT: AreaDraft = {
  shapes: [],
  past: [],
  future: [],
  text: '',
  tool: 'brush',
  size: 0.08,
  sentId: null,
  replaces: null,
};

/**
 * Two kinds of entry, with no branch or conversation id in any key:
 * - Unsent marks for a picture live under `messageId:fileId` (or `fileId` when no message id).
 * - Sent edits live under their user message's `sentId`, carrying `picture`.
 * Reset as one when the session ends.
 */
export const areaDraftsAtom: PrimitiveAtom<Record<string, AreaDraft>> = atom<
  Record<string, AreaDraft>
>({});

/** Key for the unsent entry of a picture in its message. */
export function areaDraftKey(fileId: string, messageId?: string | null): string {
  return messageId ? `${messageId}:${fileId}` : fileId;
}

/**
 * Selects what the window shows for `picture` on the active branch:
 * 1. A running sent entry (`working`).
 * 2. Otherwise, the newest sent entry on this branch that is settled (`done`/`stopped` awaiting
 *    result/cleanup), failed, or holding `changed` edits.
 * 3. Otherwise, the picture's unsent entry at `picture`, or an empty draft.
 */
export function selectAreaDraft(
  drafts: Record<string, AreaDraft>,
  picture: string,
  turnOf?: (sentId: string) => AreaTurn | null,
  fallbackTurn?: { sentId: string | null; turn: AreaTurn | null },
): { key: string; draft: AreaDraft; turn: AreaTurn | null } {
  const keys = Object.keys(drafts);
  let best: { key: string; draft: AreaDraft; turn: AreaTurn | null } | null = null;
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    const entry = drafts[key];
    if (!entry) {
      continue;
    }
    const isBranchEntry =
      entry.picture === picture ||
      (key === picture &&
        (entry.sentId != null || entry.replaces != null || entry.changed != null));
    if (!isBranchEntry) {
      continue;
    }
    const turnId = entry.sentId ?? entry.replaces ?? key;
    let turn: AreaTurn | null = null;
    if (turnOf) {
      turn = turnOf(turnId);
    } else if (entry.sentId != null && entry.sentId === fallbackTurn?.sentId) {
      turn = fallbackTurn.turn;
    }
    if (turnOf && !turn) {
      continue;
    }
    if (turn?.status === 'working') {
      return { key, draft: entry, turn };
    }
    if (best != null) {
      continue;
    }
    if (entry.sentId != null && turn != null) {
      best = { key, draft: entry, turn };
    } else if (entry.sentId == null && entry.changed != null) {
      best = { key, draft: entry, turn: null };
    }
  }
  if (best) {
    return best;
  }
  const unsent = drafts[picture];
  if (unsent && unsent.sentId == null && unsent.replaces == null && unsent.changed == null) {
    return { key: picture, draft: unsent, turn: null };
  }
  return { key: picture, draft: EMPTY_AREA_DRAFT, turn: null };
}

export function useAreaDraft(
  fileId: string,
  messageId?: string | null,
): [AreaDraft, (update: SetStateAction<AreaDraft>) => void] {
  const key = areaDraftKey(fileId, messageId);
  const [drafts, setDrafts] = useAtom(areaDraftsAtom);
  const setDraft = useCallback(
    (update: SetStateAction<AreaDraft>) =>
      setDrafts((all) => {
        const current = all[key] ?? EMPTY_AREA_DRAFT;
        const next = typeof update === 'function' ? update(current) : update;
        return next === current ? all : { ...all, [key]: next };
      }),
    [key, setDrafts],
  );
  return [drafts[key] ?? EMPTY_AREA_DRAFT, setDraft];
}

/** What the app knows about editing an area of one picture, where it can be done at all. */
export type ImageArea = {
  /** Whether the agent of the chat can edit a selected area. */
  supported: boolean;
  /** Whether an answer is running, which a new area cannot join. */
  running: boolean;
  /** The turn the given message started. */
  turn: AreaTurn | null;
  /** Reads the turn started by `sentId` on the active branch. */
  turnOf?: (sentId: string) => AreaTurn | null;
  /**
   * Sends the change as a chat message, or tries the message `previous` again: the id of the
   * message now awaited, or `null` when the chat refused it.
   */
  send: (edit: TImageEdit, text: string, previous?: string | null) => string | null;
  /** Stops the live turn only when it owns `sentId`. */
  stop: (sentId?: string | null) => void;
};
