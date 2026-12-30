import { isAIMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';

/** A caller tool ends the graph without an interrupt. Only the unanswered turn belongs to the caller. */
export function awaitsCaller(
  messages: readonly BaseMessage[],
  names?: ReadonlySet<string>,
): boolean {
  if (!names?.size) return false;
  const last = messages[messages.length - 1];
  return (
    last != null &&
    isAIMessage(last) &&
    last.tool_calls?.some((call) => !!call.id && names.has(call.name)) === true
  );
}

/** What tells who asked for the work after it, of a message as the library keeps it. */
export interface ContinuationMessage {
  readonly _getType?: () => string;
  readonly additional_kwargs?: Readonly<Record<string, unknown>>;
}

/** `steer` is a person who wrote to the agent at work, `person` one who wrote to it at rest. */
type Asker = 'hook' | 'steer' | 'person';

/**
 * Who last gave the agent something to do. What a hook adds to the result of a tool is no request,
 * but a person who writes while tools run has asked for something new.
 */
export function findAsker(messages: readonly ContinuationMessage[]): Asker | undefined {
  const typeAt = (index: number): string | undefined => messages[index]?._getType?.();
  let end = messages.length - 1;
  while (end >= 0) {
    if (typeAt(end) !== 'human') {
      end--;
      continue;
    }
    let start = end;
    while (typeAt(start - 1) === 'human') {
      start--;
    }
    const sources = new Set<unknown>();
    for (const message of messages.slice(start, end + 1)) {
      sources.add(message.additional_kwargs?.source);
    }
    const followsTool = typeAt(start - 1) === 'tool';
    if (!followsTool && sources.has('hook')) return 'hook';
    if (sources.has('steer')) return 'steer';
    if (!followsTool) return 'person';
    end = start - 1;
  }
  return undefined;
}

/**
 * Whether the last thing that kept the agent going after a finished answer was a hook, and not a
 * message that a person sent meanwhile.
 */
export const followsHook = (messages: readonly ContinuationMessage[]): boolean =>
  findAsker(messages) === 'hook';
