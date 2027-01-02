import type { ContextEntry, ContextSource, SendSnapshot } from './registry';
import type { RenderedAnchor, TurnContextMessage } from './anchor';
import type { SummarySegment } from '../contextUpdates';
import type { LiveToolGroups, ToolPlan } from './tools';
import type { RetainedAnswers } from '../hitl/answers';
import {
  findGone,
  readOwned,
  storeOwned,
  SEGMENT_KEY_PREFIX,
  getWithheldKeys,
  findContextSource,
  compareContextKeys,
  collectLiveContext,
} from './registry';
import { collectAnchoredToolNames, findToolResets, isToolGroupKey, planTools } from './tools';
import { ANSWERS_CONTEXT_KEY, readAnswersNote, readShownAnswers } from '../hitl/answers';
import { createAnchor, reanchor, readEntries, renderAnchor } from './anchor';
import { applyMemoryDiff, diffMemory, retractsMemory } from './memory';
import { summarySegmentAt } from '../contextUpdates';
import { ContextPartKeys } from '../systemParts';

/** A branch's last segment. */
export interface Segment extends SummarySegment {
  /** The first message whose stored changes the anchor does not include. */
  eventsFrom: number;
}

export interface TurnPlan {
  /** What the model knows from the system prompt in this segment, in system order. */
  anchor: ContextEntry[];
  /** Whether this turn opened the segment, so `anchor` is not stored yet. */
  opened: boolean;
  /** Set when this turn opened the segment: where to store `anchor` (null: the conversation). */
  anchorTarget?: { messageId: string | null };
  /** Why this turn re-anchored a segment without a compaction (a declared reset). */
  reset?: string[];
  segment: Segment;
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
  setRetrievedContext: (
    rag: string | undefined,
    /** Where `rag` was looked for. */
    files?: readonly string[],
    /** The files of earlier messages that are still there. */
    readable?: readonly string[],
  ) => void;
  /** First message index expected to survive SDK window pruning; updates before it are not assumed known. */
  setRetainedFrom: (index: number) => void;
  /**
   * Finds the answers to earlier questions that the model would not read, and tells them with the
   * message sent this turn. Tool results of up to `limit` characters tell their own. Call it again
   * once the size of the history is known.
   */
  tellAnswers: (limit: number) => void;
  /** Entries the message sent this turn announced, once rendered; undefined when none is sent. */
  currentEntries?: ContextEntry[];
  /**
   * Whether the branch has used tool groups, in the anchor or a rendered update: from then on
   * deferred tools are reached through the dispatcher, so `tools` stays fixed.
   */
  dispatch: boolean;
  /** The changes of tool groups and skills that `lines` has rendered. */
  updates: ContextEntry[];
  /** The tools this turn binds, once the history pass rendered; undefined leaves them as loaded. */
  planTools: () => ToolPlan | undefined;
}

function diffLive(
  known: ReadonlyMap<string, string>,
  live: ReadonlyMap<string, string>,
  withheld: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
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
    if (
      source.resets === true ||
      withheld.has(key) ||
      /** Unreachable for now, not switched off: the model keeps knowing it. */
      (value == null && unavailable.has(key))
    ) {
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

/**
 * The segment the branch ends in, in one walk back from its end. A compaction opens one after
 * its summary; a declared reset opens one on the user message that stores its anchor.
 */
export function findSegment(
  messages: readonly TurnContextMessage[],
  end: number = messages.length,
): Segment {
  let reset = -1;
  for (let i = end - 1; i >= 0; i--) {
    const summary = summarySegmentAt(messages, i);
    if (summary != null) {
      return reset >= 0
        ? { carrier: reset, eventsFrom: reset, visibleFrom: summary.visibleFrom }
        : { ...summary, eventsFrom: summary.carrier + 1 };
    }
    if (reset < 0 && messages[i].isCreatedByUser === true && messages[i].contextAnchor != null) {
      reset = i;
    }
  }
  return reset >= 0
    ? { carrier: reset, eventsFrom: reset, visibleFrom: 0 }
    : { carrier: -1, eventsFrom: 0, visibleFrom: 0 };
}

/** The anchor the segment before `carrier` started from, which orders a new one. */
function previousAnchor(
  messages: readonly TurnContextMessage[],
  carrier: number,
  conversationAnchor: readonly ContextEntry[] | null | undefined,
): readonly ContextEntry[] | null | undefined {
  const earlier = findSegment(messages, carrier).carrier;
  return earlier >= 0 ? messages[earlier].contextAnchor : conversationAnchor;
}

/**
 * Changes the anchor cannot absorb as updates: a source that resets, compared
 * only when the anchor recorded it, and tool changes the dispatcher cannot reach.
 */
function findResets(
  anchor: readonly ContextEntry[],
  live: ReadonlyMap<string, string>,
  toolGroups: LiveToolGroups | undefined,
): string[] {
  const reasons: string[] = [];
  for (const { key, value } of anchor) {
    if (findContextSource(key)?.resets === true && (live.get(key) ?? null) !== value) {
      reasons.push(key.slice(SEGMENT_KEY_PREFIX.length));
    }
  }
  return toolGroups != null ? [...reasons, ...findToolResets(anchor, toolGroups)] : reasons;
}

/**
 * Whether the segment tells the model a memory that was deleted or changed since. An update could
 * only say so next to the old text, so the segment starts over from the live memory.
 */
function statesOldMemory(
  anchor: readonly ContextEntry[],
  updates: readonly TurnContextMessage[],
  live: string | undefined,
): boolean {
  if (live == null) {
    return false;
  }
  const isMemory = ({ key }: ContextEntry) => key === ContextPartKeys.memory;
  let known = anchor.find(isMemory)?.value ?? null;
  for (const { contextUpdates } of updates) {
    const stored = contextUpdates?.find(isMemory)?.value;
    if (stored == null) {
      continue;
    }
    if (retractsMemory(stored)) {
      return true;
    }
    known = applyMemoryDiff(known, stored);
  }
  return retractsMemory(diffMemory(known, live));
}

/** What the model is told in a segment: its anchor and the changes stored since. */
export const readTold = (
  anchor: readonly ContextEntry[] | null | undefined,
  messages: readonly TurnContextMessage[],
  { eventsFrom }: Segment,
): ContextEntry[] =>
  [anchor, ...messages.slice(eventsFrom).map((row) => row.contextUpdates)].flatMap(readEntries);

const hasToolGroups = (entries: readonly ContextEntry[] | null | undefined) =>
  entries?.some(({ key }) => isToolGroupKey(key)) === true;

interface Fold {
  known: Map<string, string>;
  retainedKnown: Map<string, string>;
  /** Keys present in the segment anchor. */
  anchoredKeys: ReadonlySet<string>;
  /** All tool names bound across every anchored tool group. */
  anchoredToolNames: ReadonlySet<string>;
  /** The last value each key had at some point of the segment, kept after it is switched off. */
  lastSeen: Map<string, string>;
  /** The last value each key had in the anchor or retained window; pruned announcements drop out. */
  retainedLastSeen: Map<string, string>;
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
    const line = source.renderUpdate(key, value, null, fold.snapshot.agent);
    if (key === ContextPartKeys.rag) {
      fold.ragTexts.push(line);
    }
    return line;
  }
  /** Changes stored before the segment's anchor are part of it already. */
  if (!inSegment) {
    return undefined;
  }
  const knowledge = retained || isCurrent ? fold.retainedLastSeen : fold.lastSeen;
  const wasKnown = knowledge.has(key);
  const lastSeen = knowledge.get(key) ?? null;
  let previous: string | null;
  let state: string | null;
  if (retained || isCurrent) {
    ({ previous, state } = applyToKnown(fold.retainedKnown, source, key, value));
    applyToKnown(fold.known, source, key, value);
  } else {
    ({ previous, state } = applyToKnown(fold.known, source, key, value));
  }
  if (state != null) {
    fold.lastSeen.set(key, state);
    if (retained || isCurrent) {
      fold.retainedLastSeen.set(key, state);
    }
  }
  if (state === previous) {
    return undefined;
  }
  if (fold.withheld.has(key)) {
    return undefined;
  }
  const line = source.renderUpdate(
    key,
    value,
    previous,
    fold.snapshot.agent,
    wasKnown,
    lastSeen,
    isToolGroupKey(key) ? fold.anchoredToolNames : fold.anchoredKeys.has(key),
  );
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
 * before anchors existed. A sent message whose live state breaks the prefix
 * anyway (another model, agent setup or provider tools, a tool group the
 * dispatcher cannot reach, or a hidden/removed MCP server) re-anchors the
 * segment on itself the same way, and the plan reports why. A deleted or changed
 * memory does so too; a turn that sends no message then starts over without
 * storing it, which the next message does. The anchor renders here; the message
 * updates render in the caller's history pass (`lines`).
 */
export function planTurnContext({
  messages,
  segment = findSegment(messages),
  conversationAnchor,
  snapshot,
  currentIndex,
  retainedFrom,
  regenerates = false,
  answers,
}: {
  messages: readonly TurnContextMessage[];
  segment?: Segment;
  conversationAnchor?: readonly ContextEntry[] | null;
  snapshot: SendSnapshot;
  currentIndex?: number;
  /** First message index expected to survive SDK pruning into the model's context window. */
  retainedFrom?: number;
  /** The planned message is regenerated: it keeps the segment, without a declared reset. */
  regenerates?: boolean;
  /** The answers the person gave on this branch. */
  answers?: RetainedAnswers;
}): TurnPlan & RenderedAnchor {
  let { carrier } = segment;
  const stored = carrier >= 0 ? messages[carrier].contextAnchor : conversationAnchor;
  const live = collectLiveContext(snapshot);

  let anchor: ContextEntry[];
  let anchorTarget: TurnPlan['anchorTarget'];
  let reset: string[] | undefined;
  const storedAnchor = stored != null ? readEntries(stored) : undefined;
  const resets =
    storedAnchor != null && currentIndex != null && !regenerates
      ? findResets(storedAnchor, live, snapshot.toolGroups)
      : [];
  const oldMemory =
    storedAnchor != null &&
    statesOldMemory(
      storedAnchor,
      messages.slice(segment.eventsFrom),
      live.get(ContextPartKeys.memory),
    );
  /** An update could only say so next to the old text, so the segment starts over without it. */
  const gone = findGone(readTold(storedAnchor, messages, segment), live);
  if (oldMemory) {
    gone.add(ContextPartKeys.memory);
  }
  const sentId = currentIndex != null && !regenerates && messages[currentIndex]?.messageId;
  if (storedAnchor != null && (resets.length > 0 || gone.size > 0) && sentId) {
    anchor = reanchor(storedAnchor, live);
    anchorTarget = { messageId: sentId };
    reset = [...new Set([...resets, ...gone])];
    carrier = currentIndex as number;
    segment = { ...segment, carrier, eventsFrom: carrier };
  } else if (storedAnchor != null && gone.size > 0) {
    anchor = reanchor(storedAnchor, live);
    segment = { ...segment, eventsFrom: messages.length };
  } else if (storedAnchor != null) {
    anchor = storedAnchor;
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
  const told = readTold(anchor, messages, segment);
  const withheld = getWithheldKeys(live, told, snapshot.toolGroups);
  const rendered = renderAnchor(anchor, withheld, snapshot.agent);
  const anchoredToolNames = collectAnchoredToolNames(anchor);
  const anchoredKeys = new Set(anchor.map(({ key }) => key));
  const fold: Fold = {
    known,
    retainedKnown,
    anchoredKeys,
    anchoredToolNames,
    lastSeen: new Map(known),
    retainedLastSeen: new Map(known),
    withheld,
    snapshot,
    memoryTexts: rendered.memoryTexts,
    memoryUpdateTexts: [],
    ragTexts: [],
    hasMemoryUpdates: false,
  };

  const unavailable = snapshot.toolGroups?.unavailable ?? new Set<string>();
  const { eventsFrom } = segment;
  /** The files of earlier messages that are still there. */
  let readable: ReadonlySet<string> = new Set();
  const keepAnswers = (entry: ContextEntry): ContextEntry =>
    entry.key === ANSWERS_CONTEXT_KEY
      ? { ...entry, value: answers?.keep(entry.value ?? '') ?? null }
      : entry;
  /** What a message told, without passages of files and answers that are not there any more. */
  const readSent = ({ contextUpdates }: TurnContextMessage): ContextEntry[] =>
    readEntries(contextUpdates)
      .map(keepAnswers)
      .filter(
        ({ key, value }) =>
          key !== ContextPartKeys.rag ||
          readOwned(value ?? '').owners.every((id) => readable.has(id)),
      )
      .sort((a, b) => compareContextKeys(a.key, b.key));
  let cachedToolPlan: { plan: ToolPlan | undefined } | undefined;

  const plan: TurnPlan & RenderedAnchor = {
    ...rendered,
    anchor,
    opened: anchor !== storedAnchor,
    anchorTarget,
    reset,
    segment,
    withheld,
    memoryUpdateTexts: fold.memoryUpdateTexts,
    ragTexts: fold.ragTexts,
    hasMemoryUpdates: false,
    dispatch: hasToolGroups(anchor),
    updates: [],
    planTools: () => {
      cachedToolPlan ??= {
        plan:
          snapshot.toolGroups != null && plan.dispatch
            ? planTools({
                agent: snapshot.agent,
                anchor,
                toolGroups: snapshot.toolGroups,
                dispatch: plan.dispatch,
              })
            : undefined,
      };
      return cachedToolPlan.plan;
    },
    setRetrievedContext: (rag, files, earlier) => {
      readable = new Set(earlier);
      const text = rag?.trim();
      if (text) {
        live.set(ContextPartKeys.rag, storeOwned(text, files));
      } else {
        live.delete(ContextPartKeys.rag);
      }
    },
    setRetainedFrom: (index) => {
      windowStart = Math.max(segment.visibleFrom, index);
    },
    tellAnswers: (limit) => {
      if (answers == null) {
        return;
      }
      const told = messages.slice(windowStart).map((message, i) => {
        if (windowStart + i === currentIndex) {
          return [];
        }
        const sent = readSent(message).find(({ key }) => key === ANSWERS_CONTEXT_KEY)?.value;
        const noted = sent ? (readAnswersNote(sent)?.sets ?? []) : [];
        return [...noted, ...readShownAnswers(message.content, limit)];
      });
      const note = answers.findMissing(told);
      if (currentIndex == null) {
        answers.tellApart(note);
      } else if (note != null) {
        live.set(ANSWERS_CONTEXT_KEY, JSON.stringify(note));
      } else {
        live.delete(ANSWERS_CONTEXT_KEY);
      }
    },
    previewLines: (message, i) => {
      if (i === currentIndex) {
        const lines: string[] = [];
        const previewKnown = new Map<string, string>(known);
        const previewLastSeen = new Map<string, string>(known);
        for (let idx = eventsFrom; idx < i; idx++) {
          for (const { key, value } of readSent(messages[idx])) {
            const source = findContextSource(key);
            if (source == null || source.kind !== 'state') {
              continue;
            }
            const { state } = applyToKnown(previewKnown, source, key, value);
            if (state != null) {
              previewLastSeen.set(key, state);
            }
          }
        }
        const pending = diffLive(previewKnown, live, withheld, unavailable);
        for (const { key, value } of pending) {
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
          if (withheld.has(key)) {
            continue;
          }
          const wasKnown = previewLastSeen.has(key);
          const lastSeen = previewLastSeen.get(key) ?? null;
          const previous = previewKnown.get(key) ?? null;
          const line = source.renderUpdate(
            key,
            value,
            previous,
            snapshot.agent,
            wasKnown,
            lastSeen,
            isToolGroupKey(key) ? anchoredToolNames : anchoredKeys.has(key),
          );
          if (line) {
            lines.push(line);
          }
        }
        return lines.length > 0 ? lines : undefined;
      }
      const lines: string[] = [];
      for (const { key, value } of readSent(message)) {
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
        if (i < eventsFrom || withheld.has(key)) {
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
        entries = diffLive(retainedKnown, live, withheld, unavailable);
        plan.currentEntries = entries;
      } else {
        entries = readSent(message);
      }
      const lines: string[] = [];
      for (const entry of entries) {
        const line = renderEntry(
          fold,
          findContextSource(entry.key) as ContextSource,
          entry,
          i >= eventsFrom,
          i >= windowStart,
          isCurrent,
        );
        if (line) {
          lines.push(line);
          if (isToolGroupKey(entry.key)) {
            plan.dispatch = true;
          }
          if (isToolGroupKey(entry.key) || entry.key === ContextPartKeys.skills) {
            plan.updates.push(entry);
          }
        }
      }
      plan.hasMemoryUpdates = fold.hasMemoryUpdates;
      return lines.length > 0 ? lines : undefined;
    },
  };
  return plan;
}
