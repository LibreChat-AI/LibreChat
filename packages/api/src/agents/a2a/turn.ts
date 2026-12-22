import { ErrorTypes, ContentTypes } from 'librechat-data-provider';
import type { IAgentEventActorContextMeta } from '@librechat/data-schemas';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { A2ABinding } from './context';
import type { A2ATurn } from './model';
import { getReferencedQuotes, mergeQuotedText } from '~/utils/quotes';
import { getA2ABinding, readA2AContext } from './context';
import { A2ARunError } from './errors';

/** A stored message, as far as its words are concerned. */
export interface A2AStoredMessage {
  text?: string | null;
  content?: unknown;
  quotes?: unknown;
  files?: unknown;
  isCreatedByUser?: boolean | null;
}

/** A message of an API request. */
export interface A2ARequestMessage {
  role?: string;
  content?: unknown;
}

interface Said {
  user: boolean;
  text: string;
  /** Whether it holds something that is no text. */
  other?: boolean;
}

/** What a stored answer holds besides its words. It was for the reader of that chat alone. */
const ASIDES = new Set<unknown>([
  ContentTypes.THINK,
  ContentTypes.ERROR,
  ContentTypes.TOOL_CALL,
  'reasoning',
]);

function readParts(content: unknown): { text: string; other: boolean } {
  if (typeof content === 'string') return { text: content, other: false };
  if (!Array.isArray(content)) return { text: '', other: content != null };
  let text = '';
  let other = false;
  for (const part of content) {
    if (part == null || typeof part !== 'object') continue;
    const value: unknown = part.text ?? part[ContentTypes.TEXT];
    const words: unknown =
      typeof value === 'object' && value != null ? Reflect.get(value, 'value') : value;
    if (typeof words === 'string' && /^(input_|output_)?text$/.test(part.type)) text += words;
    else other = true;
  }
  return { text, other };
}

/** The last turns, as many as the operator allows. */
function keepTurns(
  said: Said[],
  { historyTurns }: Pick<A2ARuntimeOptions, 'historyTurns'>,
): Said[] {
  if (historyTurns === 0) return [];
  const starts = said.flatMap(({ user }, index) => (user ? [index] : []));
  return said.slice(starts[starts.length - historyTurns] ?? 0);
}

/** Those turns as one text. It is the user who sends it, so it says who said what. */
function renderHistory(turns: Said[]): string | undefined {
  const kept = turns.filter(({ text }) => text.trim());
  if (kept.length === 0) return undefined;
  const lines = kept.map(({ user, text }) => `${user ? 'User' : 'Assistant'}: ${text}`);
  return `Earlier in this conversation:\n\n${lines.join('\n\n')}`;
}

/**
 * The turn of a chat: the user's latest message as they wrote it, with what they quoted. The rows
 * are the stored ones, before any instruction, memory or file text is added to them.
 */
export function createA2AChatTurn({
  rows,
  binding,
  contextMeta,
}: {
  /** The branch, oldest first, ending with the user's message. */
  rows: readonly A2AStoredMessage[];
  binding: A2ABinding;
  contextMeta?: IAgentEventActorContextMeta | null;
}): A2ATurn {
  const latest = rows[rows.length - 1];
  const text = mergeQuotedText(latest?.text ?? '', getReferencedQuotes(latest?.quotes) ?? []);
  const stored = readA2AContext(contextMeta?.a2a);
  if (stored?.runtimeId === binding.runtimeId) return { text, contextId: stored.contextId };
  if (binding.options.historyTurns === 0) return { text };
  const said = rows.slice(0, -1).map((row) => ({
    user: row.isCreatedByUser === true,
    text: row.text || readParts(row.content).text,
  }));
  return { text, history: renderHistory(keepTurns(said, binding.options)) };
}

/** Stored messages as an API request would carry them, with what was attached to them. */
export const toA2ARequestMessages = (rows: readonly A2AStoredMessage[]): A2ARequestMessage[] =>
  rows.map(({ isCreatedByUser, text, content, files }) => {
    const parts = (Array.isArray(content) ? content : []).filter((part) => !ASIDES.has(part?.type));
    const attached = Array.isArray(files) && files.length > 0;
    return {
      role: isCreatedByUser ? 'user' : 'assistant',
      content: [
        { type: ContentTypes.TEXT, text: text || readParts(parts).text },
        ...parts.filter((part) => readParts([part]).other),
        ...(attached ? [{ type: 'file' }] : []),
      ],
    };
  });

/** The turn of an API request to a remote agent, or nothing for any other agent. */
export function resolveA2ARequestTurn(
  agent: Parameters<typeof getA2ABinding>[0],
  endpoint: Parameters<typeof getA2ABinding>[1],
  request: { messages: readonly A2ARequestMessage[]; instructions?: string | null },
): A2ATurn | undefined {
  const binding = getA2ABinding(agent, endpoint);
  return binding && createA2ARequestTurn({ ...request, binding });
}

/**
 * The turn of an API request, which has no stored context to continue. What the remote agent
 * would never see is refused, not dropped: earlier messages, unless `historyTurns` sends them,
 * instructions, and parts other than text.
 */
export function createA2ARequestTurn({
  messages,
  binding,
  instructions,
}: {
  messages: readonly A2ARequestMessage[];
  binding: A2ABinding;
  instructions?: string | null;
}): A2ATurn {
  const latest = messages[messages.length - 1];
  const earlier = messages.slice(0, -1);
  const { text, other } = readParts(latest?.content);
  if (
    instructions?.trim() ||
    (latest?.role ?? 'user') !== 'user' ||
    (earlier.length > 0 && binding.options.historyTurns === 0) ||
    earlier.some(({ role }) => role !== 'user' && role !== 'assistant')
  ) {
    throw new A2ARunError(ErrorTypes.A2A_HISTORY_UNSUPPORTED);
  }
  const said = earlier.map(({ role, content }) => ({
    user: role === 'user',
    ...readParts(content),
  }));
  const kept = keepTurns(said, binding.options);
  if (other || kept.some((turn) => turn.other)) {
    throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
  }
  return { text, history: renderHistory(kept) };
}
