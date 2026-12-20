import { thinkReplayHash, THINK_REPLAY_KEY_PREFIX } from '@librechat/data-schemas';
import type { ReplayCarrierPart } from './message';
import { THINK_REPLAY_FIELD } from './message';

/* Kept apart from `./message`: that module is reached from client code (the message id checks),
 * and `@librechat/data-schemas` pulls in mongoose. */

/**
 * A stored message with its provider items put back on the parts they belong to, for
 * formatting the history. Same object when it has none; never changes the input.
 */
export function attachProviderItems<
  T extends { content?: unknown; providerItems?: Record<string, unknown> | null },
>(message: T): T {
  const { providerItems, content } = message;
  if (providerItems == null || !Array.isArray(content)) {
    return message;
  }
  const attached = content.map((part: ReplayCarrierPart, index) => {
    if (part == null || typeof part !== 'object') {
      return part;
    }
    if (part.type === 'think') {
      const thinkKey = `${THINK_REPLAY_KEY_PREFIX}${index}`;
      const item = Object.prototype.hasOwnProperty.call(providerItems, thinkKey)
        ? (providerItems[thinkKey] as { hash?: unknown; replay?: unknown } | undefined)
        : undefined;
      /** A reasoning text edited after the response was saved no longer matches its blocks. */
      return item?.replay != null && item.hash === thinkReplayHash(part.think)
        ? { ...part, [THINK_REPLAY_FIELD]: item.replay }
        : part;
    }
    const toolCall = part.tool_call;
    if (toolCall == null || typeof toolCall !== 'object') {
      return part;
    }
    const id = toolCall.id as string | undefined;
    return id != null &&
      Object.prototype.hasOwnProperty.call(providerItems, id) &&
      providerItems[id] != null
      ? { ...part, tool_call: { ...toolCall, providerItems: providerItems[id] } }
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
 * tool calls and think parts, in the same walk.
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
