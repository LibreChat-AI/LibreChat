import { Tools, isUsableSummaryPart } from 'librechat-data-provider';
import type { IContextEntry } from '@librechat/data-schemas';
import type { ReusedUserMessage } from '~/messages/history';
import { getPromptTime } from './promptCache';

type Instant = string | number | Date;

/** The fields of a history row that decide its prompt-time context update. */
export interface ContextUpdateMessage {
  messageId?: string | null;
  isCreatedByUser?: boolean;
  createdAt?: Instant | null;
  content?: unknown;
}

/**
 * Wraps mid-conversation context in the block prepended to a user message.
 * Changes reach the model as events in the history instead of edits to the
 * system prompt, which keeps the cached prompt prefix intact.
 */
export function formatContextUpdate(lines: string[]): string {
  return `<context_update>\n${lines.join('\n')}\n</context_update>`;
}

function getRetainedFromMessageId(part: unknown): string | undefined {
  const coverage = (part as { coverage?: { retainedFromMessageId?: unknown } }).coverage;
  const id = coverage?.retainedFromMessageId;
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined;
}

/** Where the latest usable summary splits a branch. */
export interface SummarySegment {
  /** Index of the message carrying the summary; -1 when there is none. */
  carrier: number;
  /** First message the model still sees. */
  visibleFrom: number;
}

/**
 * Locates the latest usable summary of a branch. Mirrors the agents SDK
 * formatter: a summary that names `coverage.retainedFromMessageId` (an earlier
 * or the same message) keeps history from that message, any other summary
 * keeps history from the message that carries it.
 */
export function findSummarySegment(messages: readonly ContextUpdateMessage[]): SummarySegment {
  for (let i = messages.length - 1; i >= 0; i--) {
    const segment = summarySegmentAt(messages, i);
    if (segment != null) {
      return segment;
    }
  }
  return { carrier: -1, visibleFrom: 0 };
}

/** The segment a usable summary on message `i` opens; undefined when it carries none. */
export function summarySegmentAt(
  messages: readonly ContextUpdateMessage[],
  i: number,
): SummarySegment | undefined {
  const { content } = messages[i];
  if (!Array.isArray(content)) {
    return undefined;
  }
  for (let j = content.length - 1; j >= 0; j--) {
    const part = content[j];
    if (!isUsableSummaryPart(part)) {
      continue;
    }
    const retained = getRetainedFromMessageId(part);
    if (retained != null) {
      for (let k = i; k >= 0; k--) {
        if (messages[k].messageId === retained) return { carrier: i, visibleFrom: k };
      }
    }
    return { carrier: i, visibleFrom: i };
  }
  return undefined;
}

/**
 * Index of the first message the model still sees once the latest usable
 * summary replaces the history it covers; 0 when there is no summary.
 */
export function findSummaryBoundaryIndex(messages: readonly ContextUpdateMessage[]): number {
  return findSummarySegment(messages).visibleFrom;
}

/** `dynamicToolContextMap` key of agent instructions resolved from temporal special variables. */
export const AGENT_TEMPORAL_INSTRUCTIONS_KEY = 'agent_temporal_instructions';

export function getTemporalAgentInstructions(
  map: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const text = map?.[AGENT_TEMPORAL_INSTRUCTIONS_KEY];
  return typeof text === 'string' && text !== '' ? text : undefined;
}

/**
 * `dynamicToolContextMap` entries that resolve against the conversation start:
 * the same for the whole conversation, unlike the rest of the map (queued and
 * missing code files), which can change on any turn.
 */
const CONVERSATION_CONTEXT_KEYS: readonly string[] = [
  AGENT_TEMPORAL_INSTRUCTIONS_KEY,
  Tools.web_search,
];

/**
 * Splits an agent's dynamic context by how long it holds. The conversation-dated
 * entries become the SDK's `conversation_instructions`, which stay in the system
 * message behind their own cache breakpoint, instead of riding the per-turn tail
 * that providers with prompt caching move behind the history and rewrite on
 * every request.
 */
export function splitConversationContext(map: Record<string, unknown> | undefined): {
  conversation: string;
  dynamic: Record<string, unknown>;
} {
  const conversation: string[] = [];
  const dynamic: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    if (!CONVERSATION_CONTEXT_KEYS.includes(key)) {
      dynamic[key] = value;
    } else if (typeof value === 'string' && value !== '') {
      conversation.push(value);
    }
  }
  return { conversation: conversation.join('\n').trim(), dynamic };
}

/**
 * Whether any agent's system prompt states the conversation date (the web
 * search runtime context or resolved temporal instructions). Only then is
 * there a date for a later message to announce a change from.
 */
export function hasConversationDateContext(
  agents: Iterable<{ dynamicToolContextMap?: Record<string, unknown> } | null | undefined>,
): boolean {
  for (const agent of agents) {
    const map = agent?.dynamicToolContextMap;
    if (map?.[Tools.web_search] || map?.[AGENT_TEMPORAL_INSTRUCTIONS_KEY]) {
      return true;
    }
  }
  return false;
}

interface PromptTimestampConfig {
  endpoints?: { agents?: { promptMessageTimestamps?: boolean } };
}

function isPromptMessageTimestampsEnabled(config?: PromptTimestampConfig | null): boolean {
  return config?.endpoints?.agents?.promptMessageTimestamps === true;
}

/** The stored user row that this turn will rebuild, if any. */
export function selectReusedUserMessage(
  user: string | null,
  id: string,
  overrideUserId: string | undefined,
  opts: {
    isEdited?: boolean;
    isCompaction?: boolean;
    overrideParentMessageId?: string | null;
    recoveredSteerId?: string;
  },
  skipSaveUserMessage?: boolean,
): ReusedUserMessage | undefined {
  if (
    !user ||
    opts.isEdited ||
    opts.isCompaction ||
    (id !== opts.overrideParentMessageId &&
      id !== opts.recoveredSteerId &&
      !(skipSaveUserMessage && id === overrideUserId))
  ) {
    return undefined;
  }
  return { id };
}

/** The context changes a turn's user message announced, set on the request by the turn context. */
export interface TurnContextUpdates {
  messageId: string;
  entries: IContextEntry[];
}

type TurnTimestampRequest = {
  turnStartedAt?: number;
  turnContextUpdates?: TurnContextUpdates;
};

/**
 * Insert-time `createdAt` for this turn's user message: the turn start that
 * dated it in the prompt, so later turns render the same note.
 */
function getTurnUserMessageCreatedAt(req?: TurnTimestampRequest | null): Date | undefined {
  const turnStartedAt = req?.turnStartedAt;
  return turnStartedAt != null && Number.isFinite(turnStartedAt)
    ? new Date(turnStartedAt)
    : undefined;
}

/**
 * When the message at `index` of an API turn was sent, for a turn whose prompt states it. A caller
 * can send several at once: they are a millisecond apart, so they are read back in their order.
 */
export function getTurnSentAt(
  req: TurnTimestampRequest | null | undefined,
  index: number,
): Date | undefined {
  const start = getTurnUserMessageCreatedAt(req);
  return start && new Date(start.getTime() + index);
}

/**
 * The messages of an API turn as its prompt dates them. Those from `current` on were sent with this
 * turn and are not stored yet.
 */
export function dateTurnMessages<T extends { role: string }>(
  messages: readonly T[],
  current: number,
  req: TurnTimestampRequest,
): (T & Pick<ContextUpdateMessage, 'createdAt' | 'isCreatedByUser'>)[] {
  return messages.map((message, i) =>
    i < current
      ? message
      : {
          ...message,
          isCreatedByUser: message.role === 'user',
          createdAt: getTurnSentAt(req, i - current),
        },
  );
}

/** Keeps what a run told with its message after that was saved: the end of the turn saves it again. */
export const storeContextUpdates =
  (req: TurnTimestampRequest, messageId: string) =>
  (entries: TurnContextUpdates['entries']): void => {
    req.turnContextUpdates = { messageId, entries };
  };

/** The context changes that the message with this id announced, to be stored with it. */
export function getContextUpdates(
  req: TurnTimestampRequest | null | undefined,
  messageId: string,
): IContextEntry[] | undefined {
  const updates = req?.turnContextUpdates;
  return updates?.messageId === messageId ? updates.entries : undefined;
}

/** Attribute the persisted input without adding a model to the live turn or replacing a known one. */
export function withInputModel<T extends { model?: string; isCreatedByUser?: boolean }>(
  message: T,
  model?: string,
): T {
  return message.isCreatedByUser === false || message.model != null || !model
    ? message
    : { ...message, model };
}

/** Edited replies replay a stored input. Keep its database attribution out of live events. */
export function inputForStream<T extends { model?: string | null; isCreatedByUser?: boolean }>(
  message: T,
): T | (Omit<T, 'model'> & { model: null }) {
  return message?.isCreatedByUser && message.model != null ? { ...message, model: null } : message;
}

/** Omit `message` only at a known user-message write site. */
export function getTurnSaveMetadata(
  req: TurnTimestampRequest | null | undefined,
  context: string,
  message?: { isCreatedByUser?: boolean; messageId?: string | null },
): { context: string; createdAtOnInsert?: Date; contextUpdates?: IContextEntry[] } {
  if (message != null && message.isCreatedByUser !== true) {
    return { context };
  }
  const createdAtOnInsert = getTurnUserMessageCreatedAt(req);
  const updates = req?.turnContextUpdates;
  /** Only the user message the turn context announced the changes on stores them. */
  const contextUpdates =
    updates != null && (message?.messageId == null || message.messageId === updates.messageId)
      ? updates.entries
      : undefined;
  return {
    context,
    ...(createdAtOnInsert != null && { createdAtOnInsert }),
    ...(contextUpdates != null && { contextUpdates }),
  };
}

/** Epoch milliseconds of a stored or request time, or `undefined` when it is missing or invalid. */
function toTime(value: Instant | null | undefined): number | undefined {
  if (value == null) {
    return undefined;
  }
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? undefined : time;
}

interface LocalTime {
  /** `YYYY-MM-DD`, the key a date change is detected by */
  day: string;
  /** As `{{current_date}}` renders it */
  date: string;
  /** As `{{current_datetime}}` renders it */
  datetime: string;
}

const LOCAL_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'long',
  timeZoneName: 'longOffset',
};

/**
 * Renders instants in `timezone` exactly as the `{{current_date}}` and
 * `{{current_datetime}}` prompt variables do, falling back to the server's zone
 * for a missing or invalid one as `replaceSpecialVars` does. One formatter per
 * request instead of a timezone conversion per message: the history pass runs
 * on every turn over every visible user message.
 */
function createLocalTime(timezone?: string): (time: number) => LocalTime {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      ...LOCAL_TIME_OPTIONS,
      timeZone: timezone || undefined,
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', LOCAL_TIME_OPTIONS);
  }
  return (time) => {
    const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
    for (const { type, value } of formatter.formatToParts(time)) {
      parts[type] = value;
    }
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    /** `GMT` at zero offset, otherwise `GMT±HH:MM` */
    const offset = parts.timeZoneName?.slice(3) || '+00:00';
    return {
      day,
      date: `${day} (${parts.weekday})`,
      datetime: `${day} ${parts.hour}:${parts.minute}:${parts.second} ${offset} (${parts.weekday})`,
    };
  };
}

export interface PromptClock {
  turnStartedAt?: number;
  conversationCreatedAt?: string;
  body?: { timezone?: string } | null;
}

/**
 * A day-change note in history can be pruned; the active run still needs its date. With `exact`
 * also the time, for a run that does not see when the messages of the chat were sent.
 */
export function formatRunDateContext(clock?: PromptClock, exact = false): string | undefined {
  const start = toTime(clock?.conversationCreatedAt);
  const turn = toTime(clock?.turnStartedAt);
  if (start == null || turn == null || start === turn) {
    return;
  }
  const localTime = createLocalTime(clock?.body?.timezone);
  const current = localTime(turn);
  if (exact) {
    return formatContextUpdate([`Current date and time for this run: ${current.datetime}`]);
  }
  if (localTime(start).day !== current.day) {
    return formatContextUpdate([`Current date for this run: ${current.date}`]);
  }
}

/** The turn context's part of the history pass (see `turnContext`). */
export interface HistoryLedger {
  segment: SummarySegment;
  /** Lines of a visible user message's update; called once per message, in order. */
  lines: (message: ContextUpdateMessage, i: number) => string[] | undefined;
  /** Side-effect-free preview of update lines for token-budget estimation before folding. */
  previewLines?: (message: ContextUpdateMessage, i: number) => string[] | undefined;
  /** The message whose update is rendered after the history pass, once retrieval is done. */
  deferredIndex?: number;
  /** Context retrieved for the deferred message (RAG), set before its update is rendered. */
  setRetrievedContext?: (
    rag: string | undefined,
    files?: readonly string[],
    readable?: readonly string[],
  ) => void;
  /** Per-message token counts, set before deferred updates render so pruned history is restated. */
  setTokenCounts?: (counts: Record<number, number>) => void;
}

/** What an agent's prompt states about time. */
export interface DatedAgent {
  dynamicToolContextMap?: Record<string, unknown>;
  /** Its instructions state the time of day at which the conversation started. */
  statesTime?: boolean;
}

export interface HistoryContextInput {
  req: PromptClock & { config?: PromptTimestampConfig };
  messages: readonly ContextUpdateMessage[];
  agents: Iterable<DatedAgent | null | undefined>;
  ledger?: HistoryLedger;
}

/**
 * Notes to prepend to the prompt copies of a request's history, by message index.
 * Every note derives from stored message times and the conversation start, so a
 * message renders the same on every later turn; the current message is not
 * stored yet and is dated by the turn start.
 *
 * - When an agent's prompt states the conversation date: a user message sent on
 *   a later local date announces it, and later messages compare against that
 *   date. After a summary the comparison restarts from the conversation start.
 * - With `promptMessageTimestamps`, or when an agent's instructions state the
 *   time of day: every visible user message states when it was sent.
 *
 * Notes are rendered in the request's timezone, so a user who switches timezones
 * mid-conversation re-renders earlier notes once (one prefix-cache miss).
 */
export function createHistoryContextNote({
  req,
  messages,
  agents,
  ledger,
}: HistoryContextInput):
  | ((message: ContextUpdateMessage, i: number) => string | undefined)
  | undefined {
  const dated = [...agents];
  const trackDateChanges = hasConversationDateContext(dated);
  const includeTimestamps =
    isPromptMessageTimestampsEnabled(req.config) ||
    dated.some((agent) => agent?.statesTime === true);
  if (!trackDateChanges && !includeTimestamps && ledger == null) {
    return;
  }

  const localTime =
    trackDateChanges || includeTimestamps ? createLocalTime(req.body?.timezone) : undefined;
  const anchor = trackDateChanges ? toTime(getPromptTime(req)) : undefined;
  let lastSeenDay = anchor != null ? localTime?.(anchor).day : undefined;
  const lastIndex = messages.length - 1;
  const boundary = ledger?.segment.visibleFrom ?? findSummaryBoundaryIndex(messages);
  return (message, i) => {
    if (i < boundary || message.isCreatedByUser !== true) {
      return;
    }
    const sentAt = toTime(message.createdAt ?? (i === lastIndex ? req.turnStartedAt : undefined));
    const lines: string[] = [];
    if (sentAt != null && localTime != null) {
      const local = localTime(sentAt);
      if (trackDateChanges) {
        if (lastSeenDay != null && local.day !== lastSeenDay) {
          lines.push(`Current date changed to: ${local.date}`);
        }
        lastSeenDay = local.day;
      }
      if (includeTimestamps) {
        lines.push(`Message sent: ${local.datetime}`);
      }
    }
    const ledgerLines = ledger?.lines(message, i);
    if (ledgerLines != null) {
      lines.push(...ledgerLines);
    }
    return lines.length > 0 ? formatContextUpdate(lines) : undefined;
  };
}
