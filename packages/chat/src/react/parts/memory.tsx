import { createContext, useCallback, useContext, useRef, useState } from 'react';
import { Constants, ContentTypes } from 'librechat-data-provider';
import type { Context, MutableRefObject, ReactElement, ReactNode, RefObject } from 'react';
import type { StoredContentPart } from 'librechat-data-provider';
import type { PrimitiveAtom } from 'jotai';
import { getPartKeyIndex } from '../../core/content';
import { partKeys } from '../../core/parts/keys';

export type FoldLevel = 'group' | 'phase';

/** By the part's key in its reply, or by its index where no reply names one. */
export type ReasoningDisclosures = Map<number | string, PrimitiveAtom<boolean | undefined>>;
export type ToolDisclosures = Map<string, PrimitiveAtom<boolean | undefined>>;

type Choice = { open: boolean; at: number };

/** What a person has opened and closed in one reply. */
export type ReplyMemory = {
  /** The id the reply is shown under; it changes once, when the saved id replaces the live one. */
  id: string;
  /** The conversation it belongs to, once that one has an id of its own. */
  conversation?: string;
  tools: ToolDisclosures;
  reasoning: ReasoningDisclosures;
  /** The panels inside parts, each an atom kept by {@link usePanelState}. */
  panels: Map<string, unknown>;
  /** Groups toggled by hand, by group id, for a host that keeps no map of its own. */
  groups: Map<string, { isExpanded: boolean; userOverride: boolean }>;
  /** Where focus was inside a row or wrapper that React is about to build again. */
  focus: Map<string, number>;
  /** Has the page hold on to this reply, which a person has now acted in. */
  keep: () => void;
  /** Records a panel of one part a person opened or closed. */
  mark: (part: string, panel: string, open: boolean) => void;
  /** Records a person's choice for a group or phase, on the parts it holds. */
  choose: (level: FoldLevel, parts: readonly string[], open: boolean) => void;
  /** Whether a group or phase holding these parts should stand as a person left it: the newest
   *  thing they did to it, or left open inside it. `undefined` when they have done neither. */
  chosen: (level: FoldLevel, parts: readonly string[]) => boolean | undefined;
};

/** The replies a page remembers, by message id. */
export type ReplyMemories = {
  read: (
    messageId: string,
    conversation?: string,
    saved?: ReadonlyArray<StoredContentPart | undefined>,
  ) => ReplyMemory;
  move: (memory: ReplyMemory, messageId: string) => void;
};

/** Replies with a choice in them that are kept; the one touched longest ago goes first. */
const KEPT_REPLIES = 200;

/** A conversation's id, unless it is one a new chat stands under until it is saved. */
function savedConversation(conversationId: string | null | undefined): string | undefined {
  if (conversationId === Constants.NEW_CONVO || conversationId === Constants.PENDING_CONVO) {
    return undefined;
  }
  return conversationId || undefined;
}

/** Whether a reply remembered in one conversation is being shown in another. */
function elsewhere(memory: ReplyMemory, conversation: string | undefined): boolean {
  return conversation != null && (memory.conversation ?? conversation) !== conversation;
}

function createReplyMemory(id: string, keep: (memory: ReplyMemory) => void): ReplyMemory {
  const folds = { group: new Map<string, Choice>(), phase: new Map<string, Choice>() };
  /** The panels each part has open by the person's hand, and when each was opened. */
  const opened = new Map<string, Map<string, number>>();
  let clock = 0;

  /** When a person last opened something still open on this part, as a wrapper at `level` sees it. */
  const openedAt = (level: FoldLevel, part: string): number => {
    const panel = Math.max(0, ...(opened.get(part)?.values() ?? []));
    const group = level === 'phase' ? folds.group.get(part) : undefined;
    if (group == null) {
      return panel;
    }
    if (group.open) {
      return Math.max(panel, group.at);
    }
    return panel > group.at ? panel : 0;
  };

  const memory: ReplyMemory = {
    id,
    tools: new Map(),
    reasoning: new Map(),
    panels: new Map(),
    groups: new Map(),
    focus: new Map(),
    keep: () => keep(memory),
    mark(part, panel, open) {
      keep(memory);
      const panels = opened.get(part) ?? new Map<string, number>();
      if (!open) {
        panels.delete(panel);
        return;
      }
      clock += 1;
      opened.set(part, panels.set(panel, clock));
    },
    choose(level, parts, open) {
      keep(memory);
      clock += 1;
      const choice = { open, at: clock };
      for (const part of parts) {
        folds[level].set(part, choice);
      }
    },
    chosen(level, parts) {
      let own: Choice | undefined;
      let inside = 0;
      for (const part of parts) {
        const choice = folds[level].get(part);
        if (choice != null && choice.at > (own?.at ?? 0)) {
          own = choice;
        }
        inside = Math.max(inside, openedAt(level, part));
      }
      return inside > (own?.at ?? 0) ? true : own?.open;
    },
  };
  return memory;
}

export function createReplyMemories(limit: number = KEPT_REPLIES): ReplyMemories {
  const kept = new Map<string, ReplyMemory>();
  const keep = (memory: ReplyMemory) => {
    kept.delete(memory.id);
    kept.set(memory.id, memory);
    const oldest = kept.keys().next();
    if (kept.size > limit && !oldest.done) {
      kept.delete(oldest.value);
    }
  };
  return {
    read(messageId, conversation, saved) {
      const found = kept.get(messageId);
      // A remounted row has no previous render. Only reclaim its own preliminary
      // reply, and only if the saved parts still contain its tool calls.
      if (found == null && saved != null && conversation != null && !messageId.endsWith('_')) {
        const live = kept.get(`${messageId}_`);
        if (live?.conversation === conversation && live.tools.size > 0) {
          const keys = new Set(partKeys(saved).values());
          if (Array.from(live.tools.keys()).every((key) => keys.has(key))) {
            this.move(live, messageId);
            return live;
          }
        }
      }
      return found == null || elsewhere(found, conversation)
        ? createReplyMemory(messageId, keep)
        : found;
    },
    move(memory, messageId) {
      /** A reply already remembered under that id is another one, which keeps its own. */
      if (kept.has(messageId)) {
        return;
      }
      const held = kept.get(memory.id) === memory;
      if (held) {
        kept.delete(memory.id);
      }
      memory.id = messageId;
      if (held) {
        kept.set(messageId, memory);
      }
    },
  };
}

/** The page's replies, supplied by whatever owns the page: the app's signed-in shell, a chat
 *  panel. Without one, a renderer remembers only for as long as it is mounted. */
export const ReplyMemoriesContext: Context<ReplyMemories | null> =
  createContext<ReplyMemories | null>(null);

export function ReplyMemoriesProvider({ children }: { children: ReactNode }): ReactElement {
  const [memories] = useState(() => createReplyMemories());
  return <ReplyMemoriesContext.Provider value={memories}>{children}</ReplyMemoriesContext.Provider>;
}

/** The reply a part renders in: its memory, and the key of the part that streamed at an index. */
export type Reply = {
  memory: ReplyMemory;
  keyAt: (index: number) => string;
};

export const ReplyContext: Context<Reply | null> = createContext<Reply | null>(null);

/** The keys of the parts a group or phase holds, `indices` being where each streamed. */
export function memberKeys(
  reply: Reply,
  parts: ReadonlyArray<StoredContentPart | undefined>,
  indices: ReadonlyArray<number>,
): string[] {
  const keys: string[] = [];
  parts.forEach((part, position) => {
    if (part != null) {
      keys.push(reply.keyAt(getPartKeyIndex(part, indices[position])));
    }
  });
  return keys;
}

/** What a reply has said, to tell a reply under its saved id from another reply. */
function said(content: ReadonlyArray<StoredContentPart | undefined> | undefined): string[] {
  const lines: string[] = [];
  for (const part of content ?? []) {
    if (part?.type === ContentTypes.TOOL_CALL) {
      const call = part[ContentTypes.TOOL_CALL] as { id?: string } | undefined;
      lines.push(`call:${call?.id ?? ''}\n`);
    } else if (part?.type === ContentTypes.THINK) {
      const think = typeof part.think === 'string' ? part.think : (part.think?.value ?? '');
      lines.push(`think:${think}`);
    } else if (part?.type === ContentTypes.TEXT) {
      const text = typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
      if (text) {
        lines.push(`text:${text}`);
      }
    }
  }
  return lines;
}

/** Text identifies a reply only where it called and thought nothing, as saved text may change. */
function continues(
  before: ReadonlyArray<StoredContentPart | undefined> | undefined,
  after: ReadonlyArray<StoredContentPart | undefined> | undefined,
): boolean {
  const held = said(before);
  const acts = held.filter((line) => !line.startsWith('text:'));
  const lines = said(after);
  /** hide_sequential_outputs can strip all intermediate thoughts on save. Only accept that
   *  omission with a call id to identify the reply, and still require every call to match. */
  const filtered =
    acts.some((line) => line.startsWith('call:') && line !== 'call:\n') &&
    !lines.some((line) => line.startsWith('think:'));
  return (acts.length > 0 ? acts : held).every(
    (line) =>
      (filtered && line.startsWith('think:')) || lines.some((next) => next.startsWith(line)),
  );
}

/**
 * The memory of the reply a renderer shows. A live reply streams under a placeholder id ending in
 * `_` and takes its saved id later, which keeps the memory; any other change of id is another
 * reply, as is a placeholder's successor that does not hold what the placeholder said, and the same
 * id in another conversation.
 */
export function useReplyMemory(
  messageId: string,
  conversationId: string | null | undefined,
  isLatestMessage: boolean,
  content: ReadonlyArray<StoredContentPart | undefined> | undefined,
): ReplyMemory {
  const page = useContext(ReplyMemoriesContext);
  /** A reply drawn inside another, such as a picture of a child's row, keeps its own. */
  const nested = useContext(ReplyContext) != null;
  const [own] = useState(() => createReplyMemories());
  const memories = nested ? own : (page ?? own);
  const shown = useRef<{
    memories: ReplyMemories;
    memory: ReplyMemory;
    content: ReadonlyArray<StoredContentPart | undefined> | undefined;
  } | null>(null);
  const conversation = savedConversation(conversationId);
  const previous = shown.current;
  if (
    previous != null &&
    previous.memories === memories &&
    previous.memory.id !== messageId &&
    isLatestMessage &&
    previous.memory.id.endsWith('_') &&
    !messageId.endsWith('_') &&
    !elsewhere(previous.memory, conversation) &&
    continues(previous.content, content)
  ) {
    memories.move(previous.memory, messageId);
  }
  if (
    previous == null ||
    previous.memories !== memories ||
    previous.memory.id !== messageId ||
    elsewhere(previous.memory, conversation)
  ) {
    shown.current = {
      memories,
      memory: memories.read(messageId, conversation, content),
      content,
    };
  }
  shown.current!.content = content;
  shown.current!.memory.conversation ??= conversation;
  return shown.current!.memory;
}

const FOCUSABLE =
  'button, summary, a[href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

/**
 * Keeps keyboard focus on a row or wrapper that React builds again around it, as when a call
 * joins a group or a group is folded into a phase. `ref` also receives the node, and `rows` are
 * the parts a wrapper holds: when one had focus and did not come back, the wrapper's first
 * button takes it.
 */
export function useKeptFocus<T extends HTMLElement>(
  name: string | undefined,
  ref?: RefObject<T>,
  rows?: () => readonly string[],
): (node: T | null) => void {
  const memory = useContext(ReplyContext)?.memory;
  const held = useRef<T | null>(null);
  const latest = useRef(rows);
  latest.current = rows;
  return useCallback(
    (node: T | null) => {
      const previous = held.current;
      held.current = node;
      if (ref != null) {
        (ref as MutableRefObject<T | null>).current = node;
      }
      if (memory == null || name == null) {
        return;
      }
      if (node == null) {
        const at = Array.from(previous?.querySelectorAll(FOCUSABLE) ?? []).indexOf(
          document.activeElement as Element,
        );
        if (at >= 0) {
          memory.focus.set(name, at);
          /** Only the commit that took the element away may give focus back. */
          queueMicrotask(() => memory.focus.clear());
        }
        return;
      }
      if (memory.focus.size === 0 || document.activeElement !== document.body) {
        return;
      }
      const inside = latest.current?.().some((row) => memory.focus.has(`row:${row}`)) === true;
      const at = memory.focus.get(name) ?? (inside ? 0 : undefined);
      if (at != null) {
        node.querySelectorAll<HTMLElement>(FOCUSABLE)[at]?.focus({ preventScroll: true });
      }
    },
    [memory, name, ref],
  );
}
