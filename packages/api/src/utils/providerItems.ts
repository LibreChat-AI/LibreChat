import {
  thinkReplayHash,
  toolCallProviderItemKey,
  THINK_REPLAY_KEY_PREFIX,
} from '@librechat/data-schemas';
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
  const idCounts = new Map<string, number>();
  for (const part of content as ReplayCarrierPart[]) {
    const id =
      part != null &&
      typeof part === 'object' &&
      part.tool_call != null &&
      typeof part.tool_call === 'object'
        ? part.tool_call.id
        : undefined;
    if (typeof id === 'string' && id !== '') {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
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
    const id = toolCall.id;
    if (typeof id !== 'string' || id === '') {
      return part;
    }
    const keyed = toolCallProviderItemKey(index, id);
    let items: unknown;
    if (Object.prototype.hasOwnProperty.call(providerItems, keyed)) {
      items = providerItems[keyed];
    } else if (idCounts.get(id) === 1 && Object.prototype.hasOwnProperty.call(providerItems, id)) {
      items = providerItems[id];
    }
    return items != null ? { ...part, tool_call: { ...toolCall, providerItems: items } } : part;
  });
  return { ...message, content: attached };
}

type HistoryRow = {
  addedConvo?: unknown;
  content?: unknown;
  providerItems?: Record<string, unknown> | null;
};

/**
 * Per-row mapping of the history branch walk (`getMessagesForConversation`): stored provider
 * items are reattached to original content indices before checkpoint slicing (`prepareRow`)
 * and before multi-agent filtering (`mapMethod`), so neither shifts replay indices.
 */
export function createHistoryRowMapping<T>(mapAgents: (message: T) => T): {
  prepareRow: (message: T) => T;
  mapCondition: (message: T) => boolean;
  mapMethod: (message: T) => T;
} {
  return {
    prepareRow: (message) => attachProviderItems(message as HistoryRow) as T,
    mapCondition: (message) => (message as HistoryRow).addedConvo === true,
    mapMethod: mapAgents,
  };
}
