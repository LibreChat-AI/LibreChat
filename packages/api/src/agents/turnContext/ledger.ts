import type { ContextEntry, ContextSource, SendSnapshot } from './registry';
import type { RenderedAnchor, TurnContextMessage } from './anchor';
import type { SummarySegment } from '../contextUpdates';
import {
  getWithheldKeys,
  findContextSource,
  compareContextKeys,
  collectLiveContext,
} from './registry';
import { createAnchor, reanchor, readEntries, renderAnchor } from './anchor';
import { findSummarySegment } from '../contextUpdates';
import { ContextPartKeys } from '../systemParts';

export interface TurnPlan {
  /** What the model knows from the system prompt in this segment, in system order. */
  anchor: ContextEntry[];
  /** Whether this turn opened the segment, so `anchor` is not stored yet. */
  opened: boolean;
  /** Set when this turn opened the segment: where to store `anchor` (null: the conversation). */
  anchorTarget?: { messageId: string | null };
  segment: SummarySegment;
  /** Keys whose text reaches the model nowhere this turn. */
  withheld: Set<string>;
  /** Memory texts the request carries, for content inspection; grows as `lines` renders. */
  memoryTexts: string[];
  /** Rendered memory update lines carried in history messages, for pause/resume PII inspection. */
  memoryUpdateTexts: string[];
  /** Retrieved file context the request carries, for content inspection; grows as `lines` renders. */
  ragTexts: string[];
  /** True once `lines` has rendered a memory update on any message in the segment. */
  hasMemoryUpdates: boolean;
  /**
   * The update lines of a visible user message. Call once per user message from
   * `segment.visibleFrom`, in order: each line depends on what the earlier ones announced.
   */
  lines: (message: TurnContextMessage, i: number) => string[] | undefined;
  /** Side-effect-free preview of update lines for token-budget estimation before folding. */
  previewLines: (message: TurnContextMessage, i: number) => string[] | undefined;
  /** Context retrieved for the message sent this turn (RAG); set before rendering it. */
  setRetrievedContext: (rag: string | undefined) => void;
  /** First message index expected to survive SDK window pruning; updates before it are not assumed known. */
  setRetainedFrom: (index: number) => void;
  /** Entries the message sent this turn announced, once rendered; undefined when none is sent. */
  currentEntries?: ContextEntry[];
}

function diffLive(
  known: ReadonlyMap<string, string>,
  live: ReadonlyMap<string, string>,
  withheld: ReadonlySet<string>,
): ContextEntry[] {
  const entries: ContextEntry[] = [];
  for (const key of [...new Set([...known.keys(), ...live.keys()])].sort(compareContextKeys)) {
    const source = findContextSource(key);
    const value = live.get(key) ?? null;
    if (source == null) {
      continue;
    }
    if (source.kind === 'message') {
      if (value != null) {
        entries.push({ key, value });
      }
      continue;
    }
    if (withheld.has(key)) {
      continue;
    }
    const previous = known.get(key) ?? null;
    const stored = source.diff != null ? source.diff(previous, value) : value;
    if (stored === undefined || (source.diff == null && value === previous)) {
      continue;
    }
    entries.push({ key, value: stored });
  }
  return entries;
}

/** The anchor the segment before `carrier` started from, which orders a new one. */
function previousAnchor(
  messages: readonly TurnContextMessage[],
  carrier: number,
  conversationAnchor: readonly ContextEntry[] | null | undefined,
): readonly ContextEntry[] | null | undefined {
  const earlier = findSummarySegment(messages.slice(0, carrier)).carrier;
  return earlier >= 0 ? messages[earlier].contextAnchor : conversationAnchor;
}

interface Fold {
  known: Map<string, string>;
  retainedKnown: Map<string, string>;
  withheld: ReadonlySet<string>;
  snapshot: SendSnapshot;
  memoryTexts: string[];
  memoryUpdateTexts: string[];
  ragTexts: string[];
  hasMemoryUpdates: boolean;
}

function applyToKnown(
  map: Map<string, string>,
  source: ContextSource,
  key: string,
  value: string | null,
): { previous: string | null; state: string | null } {
  const previous = map.get(key) ?? null;
  const state = value != null && source.apply != null ? source.apply(previous, value) : value;
  if (state == null) {
    map.delete(key);
  } else {
    map.set(key, state);
  }
  return { previous, state };
}

function renderEntry(
  fold: Fold,
  source: ContextSource,
  { key, value }: ContextEntry,
  inSegment: boolean,
  retained: boolean,
  isCurrent: boolean,
): string | undefined {
  if (source.kind === 'message') {
    if (value == null) {
      return undefined;
    }
    if (key === ContextPartKeys.rag) {
      fold.ragTexts.push(value);
    }
    return source.renderUpdate(key, value, null, fold.snapshot.agent);
  }
  /** Changes stored before the segment's anchor are part of it already. */
  if (!inSegment) {
    return undefined;
  }
  let previous: string | null;
  let state: string | null;
  if (retained || isCurrent) {
    ({ previous, state } = applyToKnown(fold.retainedKnown, source, key, value));
    applyToKnown(fold.known, source, key, value);
  } else {
    ({ previous, state } = applyToKnown(fold.known, source, key, value));
  }
  if (state === previous) {
    return undefined;
  }
  if (fold.withheld.has(key)) {
    return undefined;
  }
  const line = source.renderUpdate(key, value, previous, fold.snapshot.agent);
  if (key === ContextPartKeys.memory && value != null) {
    fold.memoryTexts.push(line);
    fold.memoryUpdateTexts.push(line);
    fold.hasMemoryUpdates = true;
  }
  return line;
}

/**
 * Plans the context of one turn on a conversation branch.
 *
 * The model knows the segment's anchor from the system prompt plus the changes
 * announced on the user messages it still sees after the anchor. The user
 * message sent this turn (`currentIndex`) gets the net difference between the
 * live sources and that knowledge, which the caller stores with it; every other
 * message renders its stored entries. Only stored data decides a message's
 * block, so it renders the same bytes on every later turn of the segment.
 *
 * A segment without a stored anchor is anchored to the live state this turn:
 * the conversation's first turn, the first turn after a compaction (keeping
 * the previous anchor's order), or the first turn of a conversation started
 * before anchors existed. The anchor renders here; the message updates render
 * in the caller's history pass (`lines`).
 */
export function planTurnContext({
  messages,
  segment = findSummarySegment(messages),
  conversationAnchor,
  snapshot,
  currentIndex,
  retainedFrom,
}: {
  messages: readonly TurnContextMessage[];
  segment?: SummarySegment;
  conversationAnchor?: readonly ContextEntry[] | null;
  snapshot: SendSnapshot;
  currentIndex?: number;
  /** First message index expected to survive SDK pruning into the model's context window. */
  retainedFrom?: number;
}): TurnPlan & RenderedAnchor {
  const { carrier } = segment;
  const stored = carrier >= 0 ? messages[carrier].contextAnchor : conversationAnchor;
  const live = collectLiveContext(snapshot);

  let anchor: ContextEntry[];
  let anchorTarget: TurnPlan['anchorTarget'];
  if (stored != null) {
    anchor = readEntries(stored);
  } else if (carrier < 0) {
    anchor = createAnchor(live);
    anchorTarget = { messageId: null };
  } else {
    const previous = readEntries(previousAnchor(messages, carrier, conversationAnchor));
    anchor = reanchor(previous, live);
    const messageId = messages[carrier].messageId;
    anchorTarget = typeof messageId === 'string' && messageId !== '' ? { messageId } : undefined;
  }

  const known = new Map<string, string>();
  for (const { key, value } of anchor) {
    if (value != null) {
      known.set(key, value);
    }
  }
  const retainedKnown = new Map<string, string>(known);
  let windowStart = Math.max(segment.visibleFrom, retainedFrom ?? segment.visibleFrom);
  const withheld = getWithheldKeys(live, known.keys());
  const rendered = renderAnchor(anchor, withheld, snapshot.agent);
  const fold: Fold = {
    known,
    retainedKnown,
    withheld,
    snapshot,
    memoryTexts: rendered.memoryTexts,
    memoryUpdateTexts: [],
    ragTexts: [],
    hasMemoryUpdates: false,
  };

  const plan: TurnPlan & RenderedAnchor = {
    ...rendered,
    anchor,
    opened: stored == null,
    anchorTarget,
    segment,
    withheld,
    memoryUpdateTexts: fold.memoryUpdateTexts,
    ragTexts: fold.ragTexts,
    hasMemoryUpdates: false,
    setRetrievedContext: (rag) => {
      const text = rag?.trim();
      if (text) {
        live.set(ContextPartKeys.rag, text);
      } else {
        live.delete(ContextPartKeys.rag);
      }
    },
    setRetainedFrom: (index) => {
      windowStart = Math.max(segment.visibleFrom, index);
    },
    previewLines: (message, i) => {
      if (i === currentIndex) {
        const lines: string[] = [];
        for (const [key, value] of live) {
          const source = findContextSource(key);
          if (source?.kind !== 'message') {
            continue;
          }
          const line = source.renderUpdate(key, value, null, snapshot.agent);
          if (line) {
            lines.push(line);
          }
        }
        return lines.length > 0 ? lines : undefined;
      }
      const entries = readEntries(message.contextUpdates).sort((a, b) =>
        compareContextKeys(a.key, b.key),
      );
      const lines: string[] = [];
      for (const { key, value } of entries) {
        const source = findContextSource(key);
        if (source == null) {
          continue;
        }
        if (source.kind === 'message') {
          if (value != null) {
            const line = source.renderUpdate(key, value, null, snapshot.agent);
            if (line) {
              lines.push(line);
            }
          }
          continue;
        }
        if (i <= carrier || withheld.has(key)) {
          continue;
        }
        const line = source.renderUpdate(key, value, null, snapshot.agent);
        if (line) {
          lines.push(line);
        }
      }
      return lines.length > 0 ? lines : undefined;
    },
    lines: (message, i) => {
      const isCurrent = i === currentIndex;
      let entries: ContextEntry[];
      if (isCurrent) {
        entries = diffLive(retainedKnown, live, withheld);
        plan.currentEntries = entries;
      } else {
        entries = readEntries(message.contextUpdates).sort((a, b) =>
          compareContextKeys(a.key, b.key),
        );
      }
      const lines: string[] = [];
      for (const entry of entries) {
        const line = renderEntry(
          fold,
          findContextSource(entry.key) as ContextSource,
          entry,
          i > carrier,
          i >= windowStart,
          isCurrent,
        );
        if (line) {
          lines.push(line);
        }
      }
      plan.hasMemoryUpdates = fold.hasMemoryUpdates;
      return lines.length > 0 ? lines : undefined;
    },
  };
  return plan;
}
