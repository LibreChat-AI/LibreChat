/** What tells who asked for the work after it, of a message as the library keeps it. */
export interface ContinuationMessage {
  readonly _getType?: () => string;
  readonly additional_kwargs?: Readonly<Record<string, unknown>>;
}

/**
 * Whether the last thing that kept the agent going after a finished answer was a hook, and not a
 * message that a person sent meanwhile. What a hook adds to the result of a tool is no such thing.
 */
export function followsHook(messages: readonly ContinuationMessage[]): boolean {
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
    if (typeAt(start - 1) !== 'tool') {
      return messages
        .slice(start, end + 1)
        .some((message) => message.additional_kwargs?.source === 'hook');
    }
    end = start - 1;
  }
  return false;
}
