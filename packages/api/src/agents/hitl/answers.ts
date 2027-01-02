import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { withMessageRole, getTokenCountForMessage } from '@librechat/agents';
import { BaseMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  ContentTypes,
  isUsableSummaryPart,
  DEFAULT_RETAINED_ANSWER_TOKENS,
} from 'librechat-data-provider';
import type { TAskUserQuestionConfig } from 'librechat-data-provider';
import type { TokenCounter } from '@librechat/agents';
import type { TurnContextUpdates } from '../contextUpdates';
import type { EncodingName } from '~/utils/tokenizer';
import { CLAUDE_TOKEN_CORRECTION, prependContextText } from '../client';
import { ASK_USER_QUESTION_TOOL_NAME } from './askUserQuestionTool';
import Tokenizer, { getExactCountWork } from '~/utils/tokenizer';
import { formatContextUpdate } from '../contextUpdates';
import { getSafeErrorMetadata } from '~/utils';

/** The projection a stored-row loader needs; nothing else is read. */
export const RETAINED_ANSWER_ROW_FIELDS =
  'messageId parentMessageId content isCreatedByUser isUserSubmitted userSubmittedPaths userSubmittedMessageFieldPaths providerBlock';

/** The key a message of the person stores the answers told with it under. */
export const ANSWERS_CONTEXT_KEY = 'answers';

/** Identifies the message with the answers of a turn that sends none of its own. */
export const RETAINED_ANSWERS_MESSAGE_ID = 'librechat:retained-answers';

/** The fields the scan reads from a stored row or an in-memory message. */
export interface RetainedAnswerSource {
  providerBlock?: string;
  messageId?: string | null;
  parentMessageId?: string | null;
  content?: unknown;
  isCreatedByUser?: boolean;
  isUserSubmitted?: boolean;
  userSubmittedPaths?: readonly string[];
  userSubmittedMessageFieldPaths?: readonly { path: string; field: string }[];
}

export interface RetainedAnswer {
  question: string;
  answer: string;
}

/** The answers one `ask_user_question` call received, in question order. */
export interface RetainedAnswerSet {
  toolCallId?: string;
  answers: RetainedAnswer[];
}

export interface RetainedAnswersConfig {
  enabled: boolean;
  maxTokens: number;
}

export type RetainedAnswerTokenCounter = (text: string) => number;

/** Answers told together, each set as the model reads it. */
export interface AnswersNote {
  sets: string[];
  /** Earlier answers that did not fit. */
  omitted?: number;
}

/** What a turn has to do for the answers of its branch. */
export interface RetainedAnswers {
  /** The answers for a turn without a new message to store them on, as `tellApart` left them. */
  block?: string;
  tokenCount: number;
  tellApart: (note: AnswersNote | undefined) => void;
  /** The answers to tell now, given the sets that the model reads anyway, by message. */
  findMissing: (told: ToldSets) => AnswersNote | undefined;
  /** A stored note without the answers that are not on the branch any more. */
  keep: (stored: string) => string | undefined;
  /** The sets that stand in a text. */
  findIn: (text: string) => string[];
}

type ToldSets = readonly (readonly string[])[];

/** The stored-row query, in the shape the data layer's `getMessages` already has. */
export type RetainedAnswerRowQuery = (
  filter: { conversationId: string; user: string },
  select: string,
) => Promise<readonly RetainedAnswerSource[] | null | undefined>;

const SEPARATOR = '\n\n';

const RETAINED_ANSWERS_HEADER = [
  '# Answers the user gave to questions asked earlier in this conversation',
  'Quoted exactly as given, oldest first. They stay in force even after the messages that carried',
  'them were summarized or dropped; do not ask these questions again unless the user changes an answer.',
].join('\n');

interface AskToolCallPart {
  type?: string;
  tool_call?: {
    id?: unknown;
    name?: unknown;
    args?: unknown;
    output?: unknown;
    inputValidationError?: unknown;
    runStepStatus?: unknown;
  };
}

interface AskedQuestion {
  id?: string;
  question: string;
}

interface AskedRequest {
  batched: boolean;
  questions: AskedQuestion[];
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A stored `args` value that is a JSON-encoded string: the question itself, as
 *  pause records written before the structured request shape carried it. */
function parseJsonString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('"')) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The questions an ask call put to the user, from its stored `args`: the batched
 *  `{ questions: [...] }` shape, the legacy single `{ question }`, or the bare
 *  question string of a pause record that predates both. */
function readRequest(args: unknown): AskedRequest | undefined {
  const bare = parseJsonString(args);
  if (bare != null) {
    return { batched: false, questions: [{ question: bare }] };
  }
  const request = parseJsonObject(args);
  if (request == null) {
    return undefined;
  }
  if (Array.isArray(request.questions)) {
    const questions = request.questions.flatMap((item: unknown) => {
      const candidate = item as { id?: unknown; question?: unknown } | null;
      if (typeof candidate?.question !== 'string' || candidate.question.length === 0) {
        return [];
      }
      return [
        {
          ...(typeof candidate.id === 'string' && candidate.id.length > 0 && { id: candidate.id }),
          question: candidate.question,
        },
      ];
    });
    return questions.length > 0 ? { batched: true, questions } : undefined;
  }
  return typeof request.question === 'string' && request.question.length > 0
    ? { batched: false, questions: [{ question: request.question }] }
    : undefined;
}

/**
 * The answers stamped on an ask call's `output`. A legacy single question is
 * stamped with the bare text the user typed, so it is quoted as is: decoding it
 * would turn a literal `{"answer": …}` reply into something the user did not
 * say. A batch is stamped as `{ answers: { id } }`, read by question id.
 */
function readAnswers(output: unknown, request: AskedRequest): RetainedAnswer[] {
  if (typeof output !== 'string' || output.length === 0) {
    return [];
  }
  if (!request.batched) {
    return [{ question: request.questions[0].question, answer: output }];
  }
  const batched = parseJsonObject(output)?.answers;
  if (batched == null || typeof batched !== 'object' || Array.isArray(batched)) {
    return [];
  }
  return request.questions.flatMap(({ id, question }) => {
    const answer = id == null ? undefined : Object.getOwnPropertyDescriptor(batched, id)?.value;
    return typeof answer === 'string' && answer.length > 0 ? [{ question, answer }] : [];
  });
}

/** A call that failed persisted its error as its `output`; that text is not an
 *  answer. Web chat marks a call whose input was refused, and a reply of the
 *  agent API keeps only that the call failed. */
function readAskToolCall(part: unknown): RetainedAnswerSet | undefined {
  const candidate = part as AskToolCallPart | null | undefined;
  const toolCall = candidate?.tool_call;
  if (
    candidate?.type !== ContentTypes.TOOL_CALL ||
    toolCall?.name !== ASK_USER_QUESTION_TOOL_NAME ||
    toolCall.inputValidationError === true ||
    toolCall.runStepStatus === 'failed'
  ) {
    return undefined;
  }
  const request = readRequest(toolCall.args);
  const answers = request == null ? [] : readAnswers(toolCall.output, request);
  if (answers.length === 0) {
    return undefined;
  }
  return {
    ...(typeof toolCall.id === 'string' && toolCall.id.length > 0 && { toolCallId: toolCall.id }),
    answers,
  };
}

/**
 * Every answered `ask_user_question` call in `sources`, in the order the sources
 * are given. Rows are already unique by message id after the branch walk, and
 * tool-call ids are not conversation-global (a provider may reuse `call_0` on
 * every turn), so nothing is merged across rows.
 */
export function collectRetainedAnswers(
  sources: readonly RetainedAnswerSource[],
): RetainedAnswerSet[] {
  const sets: RetainedAnswerSet[] = [];
  for (const source of sources) {
    if (source?.providerBlock) continue;
    if (
      source?.isUserSubmitted === true ||
      source?.isCreatedByUser === true ||
      !Array.isArray(source?.content)
    ) {
      continue;
    }
    for (const [index, part] of source.content.entries()) {
      const root = `/content/${index}`;
      const output = `${root}/tool_call/output`;
      const trustedAnswer = source.userSubmittedMessageFieldPaths?.some(
        (entry) => entry.path === output && entry.field === 'answer',
      );
      const callerAuthored = source.userSubmittedPaths?.some((path) => {
        if (path === output && trustedAnswer) return false;
        return path === '/content' || path === root || path.startsWith(`${root}/`);
      });
      if (callerAuthored) continue;
      const set = readAskToolCall(part);
      if (set != null) {
        sets.push(set);
      }
    }
  }
  return sets;
}

/**
 * The branch that ends at `parentMessageId`, oldest first: the walk the prompt
 * builder makes, without its stop at a checkpoint summary. Answers given before
 * a compaction are exactly the ones the model no longer sees. The first row
 * seen for an id wins, so a caller puts the rows it trusts most first.
 */
export function orderConversationBranch<T extends RetainedAnswerSource>(
  messages: readonly T[],
  parentMessageId: string | null | undefined,
): T[] {
  if (parentMessageId == null || parentMessageId === Constants.NO_PARENT) {
    return [];
  }
  const byId = new Map<string, T>();
  for (const message of messages) {
    const messageId = message?.messageId;
    if (typeof messageId === 'string' && !byId.has(messageId)) {
      byId.set(messageId, message);
    }
  }
  const branch: T[] = [];
  const visited = new Set<string>();
  let current: string | null | undefined = parentMessageId;
  while (typeof current === 'string' && current !== Constants.NO_PARENT && !visited.has(current)) {
    visited.add(current);
    const message = byId.get(current);
    if (message == null) {
      break;
    }
    branch.push(message);
    current = message.parentMessageId;
  }
  return branch.reverse();
}

/**
 * Whether an ordered branch reaches its root. The rows a turn holds in memory
 * stop early when a checkpoint summary bounded the history read, or when a
 * warm event-actor turn holds only its new event message; both leave the oldest
 * row pointing at a parent that is not in memory.
 */
export function reachesBranchRoot(branch: readonly RetainedAnswerSource[]): boolean {
  const root = branch[0];
  if (root == null) {
    return false;
  }
  const parent = root.parentMessageId;
  return parent == null || parent === '' || parent === Constants.NO_PARENT;
}

function renderSet(set: RetainedAnswerSet): string {
  return set.answers.map(({ question, answer }) => `Q: ${question}\nA: ${answer}`).join(SEPARATOR);
}

function omittedNote(count: number): string {
  return `(${count} earlier answer${count === 1 ? '' : 's'} omitted to stay within the retained-answer budget.)`;
}

function measureTokens(text: string, countTokens: RetainedAnswerTokenCounter): number {
  const count = countTokens(text);
  if (!Number.isFinite(count) || count < 0) {
    throw new Error('Invalid retained-answer token count');
  }
  return count;
}

export function renderAnswersNote({ sets, omitted }: AnswersNote): string {
  return [RETAINED_ANSWERS_HEADER, ...(omitted ? [omittedNote(omitted)] : []), ...sets].join(
    SEPARATOR,
  );
}

const noteSchema = z.object({ sets: z.array(z.string()), omitted: z.number().optional() });

/** A note as a message stores it; nothing for a value that is none. */
export function readAnswersNote(stored: string): AnswersNote | undefined {
  try {
    return noteSchema.safeParse(JSON.parse(stored)).data;
  } catch {
    return undefined;
  }
}

/**
 * The newest sets that fit `maxTokens` with the header, the separators and the omission note, in
 * their order. The newest one is always kept, the way the summarizer's recency window always keeps
 * the latest turn.
 */
export function fitAnswers(
  sets: readonly RetainedAnswerSet[],
  maxTokens: number,
  countTokens: RetainedAnswerTokenCounter,
): AnswersNote | undefined {
  if (sets.length === 0) {
    return undefined;
  }
  const newestFirst: string[] = [];
  const answerCounts = [0];
  const totalAnswers = sets.reduce((total, set) => total + set.answers.length, 0);
  const candidate = (count: number, note = false): AnswersNote => {
    while (newestFirst.length < count) {
      const set = sets[sets.length - newestFirst.length - 1];
      newestFirst.push(renderSet(set));
      answerCounts.push(answerCounts[answerCounts.length - 1] + set.answers.length);
    }
    return {
      sets: newestFirst.slice(0, count).reverse(),
      ...(note && { omitted: totalAnswers - answerCounts[count] }),
    };
  };
  const fits = (note: AnswersNote) =>
    measureTokens(renderAnswersNote(note), countTokens) <= maxTokens;
  let low = 0;
  let high = 1;
  while (fits(candidate(high))) {
    low = high;
    if (high === sets.length) {
      return candidate(high);
    }
    high = Math.min(sets.length, high * 2);
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(candidate(middle))) {
      low = middle;
    } else {
      high = middle;
    }
  }
  let count = Math.max(1, low);
  while (true) {
    const note = candidate(count, count < sets.length);
    if (count === 1 || fits(note)) {
      return note;
    }
    count--;
  }
}

/**
 * Whether the model reads each set already. Equal ones count as told together only where one
 * message tells them all: between them the person may have answered otherwise.
 */
function markTold(sets: readonly RetainedAnswerSet[], told: ToldSets): boolean[] {
  const left = new Map<string, number>();
  for (const message of told) {
    const counts = new Map<string, number>();
    for (const text of message) {
      const count = (counts.get(text) ?? 0) + 1;
      counts.set(text, count);
      left.set(text, Math.max(left.get(text) ?? 0, count));
    }
  }
  const marks = sets.map(() => false);
  for (let i = sets.length - 1; i >= 0; i--) {
    const text = renderSet(sets[i]);
    const count = left.get(text) ?? 0;
    marks[i] = count > 0;
    left.set(text, count - 1);
  }
  return marks;
}

/**
 * The answers from the oldest one that the model does not read, so that a changed answer never
 * comes before the one it replaces. Those that the budget leaves out count as told.
 */
function findMissing(
  sets: readonly RetainedAnswerSet[],
  told: ToldSets,
  maxTokens: number,
  countTokens: RetainedAnswerTokenCounter,
): AnswersNote | undefined {
  const marks = markTold(sets, told);
  let from = marks.indexOf(false);
  while (from >= 0) {
    const note = fitAnswers(sets.slice(from), maxTokens, countTokens);
    const start = sets.length - (note?.sets.length ?? 0);
    const next = marks.indexOf(false, start);
    if (next === start) {
      return note;
    }
    from = next;
  }
  return undefined;
}

/**
 * The sets whose own tool results the model reads in this message. A result longer than `limit`
 * may be cut, and what stands before a summary is not sent.
 */
export function readShownAnswers(content: unknown, limit: number): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const shown: string[] = [];
  for (let i = content.length - 1; i >= 0 && !isUsableSummaryPart(content[i]); i--) {
    const set = readAskToolCall(content[i]);
    if (set != null && JSON.stringify(content[i]).length <= limit) {
      shown.push(renderSet(set));
    }
  }
  return shown;
}

/** What can follow a set in a note, or in the message of its own that earlier versions sent. */
const SET_ENDS = [`${SEPARATOR}Q: `, '\n</context_update>'];

function findSet(text: string, set: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf(set); at >= 0; at = text.indexOf(set, at + 1)) {
    const end = at + set.length;
    if (end === text.length || SET_ENDS.some((mark) => text.startsWith(mark, end))) {
      found.push(set);
    }
  }
  return found;
}

/** Config as the run reads it: on unless disabled, and a positive integer budget. */
export function resolveRetainedAnswersConfig(
  config: TAskUserQuestionConfig | null | undefined,
): RetainedAnswersConfig {
  const retained = config?.retainedAnswers;
  const maxTokens = retained?.maxTokens;
  return {
    enabled: retained?.enabled !== false,
    maxTokens:
      typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens >= 1
        ? Math.floor(maxTokens)
        : DEFAULT_RETAINED_ANSWER_TOKENS,
  };
}

async function loadBranchRows(
  getMessages: RetainedAnswerRowQuery,
  conversationId: string,
  userId: string,
): Promise<readonly RetainedAnswerSource[]> {
  try {
    return (await getMessages({ conversationId, user: userId }, RETAINED_ANSWER_ROW_FIELDS)) ?? [];
  } catch (error) {
    logger.warn(
      '[retainedAnswers] Stored rows unavailable; carrying only the answers already in memory',
      getSafeErrorMetadata(error),
    );
    return [];
  }
}

/** The owner-scoped read of the branch rows, when the caller supplied what it needs. */
function resolveRowLoad(
  getMessages: RetainedAnswerRowQuery | undefined,
  conversationId: string | null | undefined,
  userId: string | null | undefined,
): (() => Promise<readonly RetainedAnswerSource[]>) | undefined {
  if (
    getMessages == null ||
    typeof conversationId !== 'string' ||
    conversationId.length === 0 ||
    typeof userId !== 'string' ||
    userId.length === 0
  ) {
    return undefined;
  }
  return () => loadBranchRows(getMessages, conversationId, userId);
}

interface BranchInput {
  /** The rows in memory, which may stop short of the branch root. */
  messages: readonly RetainedAnswerSource[];
  parentMessageId: string | null | undefined;
  /**
   * Every row the turn's history read already fetched, when it made one; used
   * to complete a branch whose rows in memory do not reach its root (a
   * checkpoint summary bounded the walk) without reading the conversation a
   * second time. Stored rows outrank the copies in memory, which may already be
   * prompt-shaped.
   */
  storedRows?: readonly RetainedAnswerSource[] | null;
  /**
   * The stored-row query, for a turn that made no history read (a warm
   * event-actor turn holds only its new event message). Called only when
   * retention is on, the branch is incomplete and no `storedRows` were given.
   */
  getMessages?: RetainedAnswerRowQuery;
  conversationId?: string | null;
  userId?: string | null;
}

type RetainedAnswersInput = (
  | BranchInput
  /** The branch itself, oldest first, from a caller that has walked it to its root. */
  | { branch: readonly RetainedAnswerSource[] }
) & { config: TAskUserQuestionConfig | null | undefined };

async function readBranch({
  messages,
  parentMessageId,
  storedRows,
  getMessages,
  conversationId,
  userId,
}: BranchInput): Promise<readonly RetainedAnswerSource[]> {
  if (parentMessageId == null || parentMessageId === Constants.NO_PARENT) {
    return [];
  }
  let branch = orderConversationBranch(
    storedRows == null ? messages : [...storedRows, ...messages],
    parentMessageId,
  );
  if (storedRows == null && !reachesBranchRoot(branch)) {
    const load = resolveRowLoad(getMessages, conversationId, userId);
    const stored = load == null ? undefined : await load();
    if (stored != null) {
      branch = orderConversationBranch([...stored, ...messages], parentMessageId);
    }
  }
  return branch;
}

/** Bytes' worth of merge work one retained-answer text may cost to count exactly
 *  (~30 ms of ordinary text); a block is measured several times per turn. Not a
 *  config field: it changes no retention decision beyond the budgeting counter's
 *  fraction-of-a-percent margin, and raising it only lets one answer stall the
 *  server again. */
const MAX_EXACT_ANSWER_COUNT_WORK = 1024 * 1024;

/**
 * Exact counting is limited to retained context. The general prompt counter's
 * 4 KiB byte-estimate shortcut would discard answers that fit the token budget.
 * Initialize lazily so disabled retention and histories without answers cost no
 * tokenizer load. Runtime recounts use this same exact-counting implementation.
 *
 * An answer is user text, and one long unbroken run in it blocks the server each
 * time the block is measured: the SDK hands this counter 8,192-character slices,
 * and one slice of unbroken CJK text takes ~0.3 s to count whole. Text past
 * {@link MAX_EXACT_ANSWER_COUNT_WORK} uses the warm budgeting counter instead: it
 * runs in linear time and errs a fraction of a percent high, never dropping an
 * answer that fits.
 */
function countRetainedAnswerMessage(message: BaseMessage, encoding: EncodingName): number {
  const count = getTokenCountForMessage(
    message,
    (text) => {
      if (
        getExactCountWork(text, { limit: MAX_EXACT_ANSWER_COUNT_WORK, encoding }) >
        MAX_EXACT_ANSWER_COUNT_WORK
      ) {
        return Tokenizer.getTokenCount(text, encoding);
      }
      const tokens = Tokenizer.countExactTokens(text, encoding);
      if (tokens == null) {
        throw new Error('Retained-answer tokenizer unavailable');
      }
      return tokens;
    },
    encoding,
  );
  return encoding === 'claude' ? Math.ceil(count * CLAUDE_TOKEN_CORRECTION) : count;
}

async function createRetainedAnswerCounter(encoding: EncodingName): Promise<TokenCounter> {
  await Tokenizer.initEncoding(encoding);
  return (message) => countRetainedAnswerMessage(message, encoding);
}

/**
 * The checkpoint carries the server-produced block separately from user text.
 * Exact-count only that block; pasted/file context keeps the normal size guard.
 * Do not mark this metadata-dependent counter content-cache-compatible: the SDK
 * cache excludes additional_kwargs. The underlying tokenizer remains cached, and
 * this closure retains only the most recently counted block across run recounts.
 */
export function withRetainedAnswerTokenCounter(
  fallback: TokenCounter,
  encoding: EncodingName,
): TokenCounter {
  let lastBlock: string | undefined;
  let lastCount = 0;
  return (message) => {
    const block = message.additional_kwargs.librechat_retained_answers;
    if (message.getType() !== 'human' || typeof block !== 'string' || !block) {
      return fallback(message);
    }
    let found = false;
    const removeBlock = (text: string): string => {
      const index = found ? -1 : text.indexOf(block);
      if (index < 0) return text;
      found = true;
      return text.slice(0, index) + text.slice(index + block.length);
    };
    const content = message.content;
    let remainder = content;
    if (typeof content === 'string') {
      remainder = removeBlock(content);
    } else if (Array.isArray(content)) {
      remainder = content.map((part) =>
        part?.type === 'text' && typeof part.text === 'string'
          ? { ...part, text: removeBlock(part.text) }
          : part,
      );
    }
    if (!found) return fallback(message);
    try {
      if (block !== lastBlock) {
        // Subtract the empty human envelope: the fallback counts it once.
        lastCount =
          countRetainedAnswerMessage(new HumanMessage(block), encoding) -
          countRetainedAnswerMessage(new HumanMessage(''), encoding);
        lastBlock = block;
      }
      return fallback(new HumanMessage({ ...message, content: remainder })) + lastCount;
    } catch (error) {
      logger.warn(
        '[retainedAnswers] Exact recount unavailable; using the run counter',
        getSafeErrorMetadata(error),
      );
      return fallback(message);
    }
  };
}

/** Collects the answers of the branch. Never rejects: a failure costs the turn its answers only. */
export async function prepareRetainedAnswers(
  input: RetainedAnswersInput & {
    countTokens?: RetainedAnswerTokenCounter;
    encoding?: EncodingName;
  },
): Promise<RetainedAnswers> {
  const { enabled, maxTokens } = resolveRetainedAnswersConfig(input.config);
  let sets: RetainedAnswerSet[] = [];
  let countTokens = input.countTokens;
  try {
    if (enabled) {
      sets = collectRetainedAnswers('branch' in input ? input.branch : await readBranch(input));
    }
    if (sets.length > 0 && countTokens == null) {
      const count = await createRetainedAnswerCounter(input.encoding ?? 'o200k_base');
      countTokens = (text) => count(new HumanMessage(text));
    }
  } catch (error) {
    logger.warn('[retainedAnswers] Answers unavailable for this turn', getSafeErrorMetadata(error));
  }
  const known = new Set(sets.map(renderSet));
  const retained: RetainedAnswers = {
    tokenCount: 0,
    tellApart: (note) => {
      retained.block = note && renderAnswersNote(note);
      retained.tokenCount = (retained.block && countTokens?.(retained.block)) || 0;
    },
    findMissing: (told) => {
      if (countTokens == null) {
        return undefined;
      }
      try {
        return findMissing(sets, told, maxTokens, countTokens);
      } catch (error) {
        logger.warn(
          '[retainedAnswers] Answers unavailable for this turn',
          getSafeErrorMetadata(error),
        );
        return undefined;
      }
    },
    keep: (stored) => {
      const note = readAnswersNote(stored);
      const kept = note?.sets.filter((set) => known.has(set)) ?? [];
      if (kept.length === 0) {
        return undefined;
      }
      return kept.length === note?.sets.length ? stored : JSON.stringify({ ...note, sets: kept });
    },
    findIn: (text) => [...known].flatMap((set) => findSet(text, set)),
  };
  return retained;
}

/** All answers of the branch, for a turn that no later one has to read the same as. */
export async function composeRetainedAnswers(
  input: Parameters<typeof prepareRetainedAnswers>[0],
): Promise<string | undefined> {
  const note = (await prepareRetainedAnswers(input)).findMissing([]);
  return note && renderAnswersNote(note);
}

/**
 * For a turn that sends no message to store the answers on. Apply after SDK summary slicing and
 * replay. Keep a dedicated ordinary human message so neither user text nor synthetic provenance is
 * modified. The caller's transcript remains unchanged for memory extraction.
 */
export function applyRetainedAnswers({
  block,
  messages,
  indexTokenCountMap = {},
  tokenCounter,
}: {
  block: string | null | undefined;
  messages: BaseMessage[];
  indexTokenCountMap?: Record<number, number>;
  tokenCounter: TokenCounter;
}): { messages: BaseMessage[]; indexTokenCountMap: Record<number, number> } {
  const unchanged = { messages, indexTokenCountMap };
  if (!block) return unchanged;
  try {
    const retained = withMessageRole(
      new HumanMessage({
        id: RETAINED_ANSWERS_MESSAGE_ID,
        content: block,
        additional_kwargs: { librechat_retained_answers: block },
      }),
      'user',
    );
    const count = tokenCounter(retained);
    if (!Number.isFinite(count) || count < 0)
      throw new Error('Invalid retained-answer token count');
    const entries = messages.flatMap((message, index) =>
      message.id === RETAINED_ANSWERS_MESSAGE_ID
        ? []
        : [{ message, count: indexTokenCountMap[index] }],
    );
    // Place before the latest ordinary human turn, or after the system prefix
    // when only a summary/assistant continuation survives. Never split tool pairs.
    let insertion = entries.length - 1;
    while (insertion >= 0) {
      const { message } = entries[insertion];
      if (
        message.getType() === 'human' &&
        message.additional_kwargs.isMeta !== true &&
        message.additional_kwargs.injected !== true &&
        message.additional_kwargs.source == null &&
        message.additional_kwargs.role !== 'system'
      )
        break;
      insertion--;
    }
    if (insertion < 0) {
      insertion = 0;
      while (insertion < entries.length && entries[insertion].message.getType() === 'system')
        insertion++;
    }
    entries.splice(insertion, 0, { message: retained, count });
    const counts: Record<number, number> = {};
    entries.forEach((entry, index) => {
      if (entry.count != null) counts[index] = entry.count;
    });
    return { messages: entries.map((entry) => entry.message), indexTokenCountMap: counts };
  } catch (error) {
    logger.warn(
      '[retainedAnswers] Prompt unchanged after application failure',
      getSafeErrorMetadata(error),
    );
    return unchanged;
  }
}

function readTexts({ content }: BaseMessage): string[] {
  return typeof content === 'string'
    ? [content]
    : content.flatMap((part) => (typeof part.text === 'string' ? [part.text] : []));
}

/**
 * The newest messages that fill up to half of the window, at four characters a token. A checkpoint
 * also holds older ones that the run may cut.
 */
function readNewest(history: readonly BaseMessage[], window: number): readonly BaseMessage[] {
  let left = window * 2;
  let from = history.length;
  while (from > 0) {
    const message = history[from - 1];
    const calls = 'tool_calls' in message ? message.tool_calls : undefined;
    left -= JSON.stringify([message.content, calls]).length;
    if (left < 0) break;
    from--;
  }
  return history.slice(from);
}

/**
 * The input of a run that goes on from its checkpoint: the new message alone, with the answers that
 * the checkpoint does not tell. Whether the run cuts a tool result is not known here, so only what
 * newer messages of the person say counts. `store` keeps the answers with the message,
 * for a later turn that is built from the history.
 */
export async function prepareRetainedAnswerInvocationMessages(
  messages: BaseMessage[],
  warm: boolean,
  readCheckpoint: () => Promise<{ values: unknown }>,
  answers?: Pick<RetainedAnswers, 'findMissing' | 'findIn'>,
  store?: (entries: TurnContextUpdates['entries']) => void,
  maxContextTokens: number = Infinity,
): Promise<BaseMessage[]> {
  if (!warm) return messages;
  const latest = messages[messages.length - 1];
  if (latest == null) return [];
  if (answers?.findMissing([]) == null || latest.getType() !== 'human') return [latest];
  try {
    const snapshot = await readCheckpoint();
    const history = (snapshot.values as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(history) || !history.every(BaseMessage.isInstance)) {
      throw new Error('Warm checkpoint messages unavailable');
    }
    const texts = readNewest(history, maxContextTokens).flatMap((message) =>
      message.getType() === 'human' ? readTexts(message) : [],
    );
    const note = answers.findMissing(texts.map(answers.findIn));
    if (note == null) return [latest];
    const message = new HumanMessage({ ...latest, content: latest.content });
    prependContextText(message, formatContextUpdate([renderAnswersNote(note)]), SEPARATOR);
    store?.([{ key: ANSWERS_CONTEXT_KEY, value: JSON.stringify(note) }]);
    return [message];
  } catch (error) {
    logger.warn('[retainedAnswers] Warm context unavailable', getSafeErrorMetadata(error));
    return [latest];
  }
}
