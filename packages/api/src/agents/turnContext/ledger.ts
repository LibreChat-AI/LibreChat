import type { ContextEntry, ContextSource, SendSnapshot, TurnContextAgent } from './registry';
import type { SummarySegment } from '../contextUpdates';
import type { TurnContextMessage } from './anchor';
import {
  ContextSourceKeys,
  getWithheldKeys,
  renderAnchorText,
  findContextSource,
  compareContextKeys,
  collectLiveContext,
} from './registry';
import { createAnchor, reanchor, readEntries } from './anchor';
import { findSummarySegment } from '../contextUpdates';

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
  /** Retrieved file context the request carries, for content inspection; grows as `lines` renders. */
  ragTexts: string[];
  /**
   * The update lines of a visible user message. Call once per user message from
   * `segment.visibleFrom`, in order: each line depends on what the earlier ones announced.
   */
  lines: (message: TurnContextMessage, i: number) => string[] | undefined;
  /** Context retrieved for the message sent this turn (RAG); set before rendering it. */
  setRetrievedContext: (rag: string | undefined) => void;
  /** Entries the message sent this turn announced, once rendered; undefined when none is sent. */
  currentEntries?: ContextEntry[];
}

/** The system prompt text of a segment's anchor. */
export interface RenderedAnchor {
  block: string;
  /** Text of the anchored memory; empty when the segment has none or it is withheld. */
  memoryBlock: string;
  /** The anchored memory, for content inspection. */
  memoryTexts: string[];
}

/** Renders an anchor for the system prompt, leaving out the withheld keys. */
export function renderAnchor(
  anchor: readonly ContextEntry[],
  withheld: ReadonlySet<string>,
  agent: TurnContextAgent,
): RenderedAnchor {
  const blocks: string[] = [];
  let memory: string | undefined;
  for (const { key, value } of anchor) {
    if (value == null || withheld.has(key)) {
      continue;
    }
    if (key === ContextSourceKeys.memory) {
      memory = value;
    }
    const text = renderAnchorText(key, value, agent);
    if (text !== '') {
      blocks.push(text);
    }
  }
  return {
    block: blocks.join('\n\n'),
    memoryBlock: memory != null ? renderAnchorText(ContextSourceKeys.memory, memory, agent) : '',
    memoryTexts: memory != null ? [memory] : [],
  };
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
    if (withheld.has(key) || (value == null && source.whenOff === 'silent')) {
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
  withheld: ReadonlySet<string>;
  snapshot: SendSnapshot;
  memoryTexts: string[];
  ragTexts: string[];
}

function renderEntry(
  fold: Fold,
  source: ContextSource,
  { key, value }: ContextEntry,
  inSegment: boolean,
): string | undefined {
  if (source.kind === 'message') {
    if (value == null) {
      return undefined;
    }
    if (key === ContextSourceKeys.rag) {
      fold.ragTexts.push(value);
    }
    return source.renderUpdate(key, value, null, fold.snapshot.agent);
  }
  /** Changes stored before the segment's anchor are part of it already. */
  if (!inSegment) {
    return undefined;
  }
  const previous = fold.known.get(key) ?? null;
  const state = value != null && source.apply != null ? source.apply(previous, value) : value;
  if (state === previous) {
    return undefined;
  }
  if (state == null) {
    fold.known.delete(key);
  } else {
    fold.known.set(key, state);
  }
  if (fold.withheld.has(key) || (value == null && source.whenOff === 'silent')) {
    return undefined;
  }
  const line = source.renderUpdate(key, value, previous, fold.snapshot.agent);
  if (key === ContextSourceKeys.memory && value != null) {
    fold.memoryTexts.push(line);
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
}: {
  messages: readonly TurnContextMessage[];
  segment?: SummarySegment;
  conversationAnchor?: readonly ContextEntry[] | null;
  snapshot: SendSnapshot;
  currentIndex?: number;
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
  const withheld = getWithheldKeys(live, known.keys());
  const rendered = renderAnchor(anchor, withheld, snapshot.agent);
  const fold: Fold = {
    known,
    withheld,
    snapshot,
    memoryTexts: rendered.memoryTexts,
    ragTexts: [],
  };

  const plan: TurnPlan & RenderedAnchor = {
    ...rendered,
    anchor,
    opened: stored == null,
    anchorTarget,
    segment,
    withheld,
    ragTexts: fold.ragTexts,
    setRetrievedContext: (rag) => {
      const text = rag?.trim();
      if (text) {
        live.set(ContextSourceKeys.rag, text);
      } else {
        live.delete(ContextSourceKeys.rag);
      }
    },
    lines: (message, i) => {
      const entries =
        i === currentIndex
          ? (plan.currentEntries = diffLive(known, live, withheld))
          : readEntries(message.contextUpdates).sort((a, b) => compareContextKeys(a.key, b.key));
      const lines: string[] = [];
      for (const entry of entries) {
        const line = renderEntry(
          fold,
          findContextSource(entry.key) as ContextSource,
          entry,
          i > carrier,
        );
        if (line) {
          lines.push(line);
        }
      }
      return lines.length > 0 ? lines : undefined;
    },
  };
  return plan;
}
