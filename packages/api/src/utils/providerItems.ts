/**
 * A stored message with its provider items put back on the tool call parts they belong to, for
 * formatting the history. Same object when it has none; never changes the input.
 */
export function attachProviderItems<
  T extends { content?: unknown; providerItems?: Record<string, unknown> | null },
>(message: T): T {
  const { providerItems, content } = message;
  if (providerItems == null || !Array.isArray(content)) {
    return message;
  }
  const attached = content.map((part: { tool_call?: { id?: string } } | null) => {
    const id = part?.tool_call?.id;
    return id != null && providerItems[id] != null
      ? { ...part, tool_call: { ...part?.tool_call, providerItems: providerItems[id] } }
      : part;
  });
  return { ...message, content: attached };
}

type HistoryRow = {
  addedConvo?: unknown;
  content?: unknown;
  providerItems?: Record<string, unknown> | null;
};

/**
 * Per-row mapping of the history branch walk (`getMessagesForConversation`): a row of an added
 * conversation goes through the multi-agent mapper, then stored provider items go back on their
 * tool calls, in the same walk.
 */
export function createHistoryRowMapping<T>(mapAgents: (message: T) => T): {
  mapCondition: (message: T) => boolean;
  mapMethod: (message: T) => T;
} {
  return {
    mapCondition: (message) => {
      const row = message as HistoryRow;
      return row.addedConvo === true || row.providerItems != null;
    },
    mapMethod: (message) =>
      attachProviderItems(
        ((message as HistoryRow).addedConvo === true ? mapAgents(message) : message) as HistoryRow,
      ) as T,
  };
}
