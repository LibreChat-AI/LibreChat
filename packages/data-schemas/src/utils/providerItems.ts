import { createHash } from 'crypto';

type ContentPart = {
  type?: string;
  think?: unknown;
  provider_replay?: unknown;
  tool_call?: Record<string, unknown>;
} | null;

/** Key of the signed reasoning of the `think` part at a content index. */
export const THINK_REPLAY_KEY_PREFIX = 'think:';

const PROVIDER_ITEMS_PATH = 'providerItems.';

/** Drops the provider items a caller put on a message update, as the field or as paths into it. */
export function deleteProviderItemsFields(update: Record<string, unknown>): void {
  for (const key of Object.keys(update)) {
    if (key === 'providerItems' || key.startsWith(PROVIDER_ITEMS_PATH)) {
      delete update[key];
    }
  }
}

/** Keeps a message document far below the MongoDB size limit; over it no items are kept, so every later turn restores the rounds the same way. */
export const MAX_PROVIDER_ITEMS_CHARS = 2_000_000;

/** Keeps a message document far below the MongoDB size limit; over it no reasoning is kept, so every later turn sees the same hole. */
export const MAX_THINK_REPLAY_CHARS = 2_000_000;

/** Fingerprint of a reasoning text; a replay is only used while its part still has this text. */
export function thinkReplayHash(think: unknown): string {
  return createHash('sha256')
    .update(typeof think === 'string' ? think : '')
    .digest('hex');
}

export type ThinkReplayItem = { hash: string; replay: unknown };

/**
 * Splits the provider output items off the parts of a response. They live in a field of their
 * own, outside `content`, so no read of the content can carry them by accident:
 * - `tool_call.providerItems` (encrypted reasoning and ids of an OpenAI Responses round), keyed
 *   by tool call id; items of a call without an id are dropped;
 * - `think.provider_replay` (signed Anthropic / Bedrock reasoning blocks), keyed by
 *   `think:<content index>` together with a hash of the part's text, so a reasoning part that
 *   was edited afterwards is not replayed.
 * @returns the content without them, and the items when any are kept; undefined when the content
 *          has none
 */
export function splitProviderItems(
  content: unknown,
): { content: unknown[]; providerItems?: Record<string, unknown> } | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const providerItems: Record<string, unknown> = {};
  const thinkItems: Record<string, ThinkReplayItem> = {};
  let stripped: unknown[] | undefined;
  content.forEach((part: ContentPart, index) => {
    if (part?.type === 'think' && part.provider_replay != null) {
      const { provider_replay: replay, ...rest } = part;
      thinkItems[`${THINK_REPLAY_KEY_PREFIX}${index}`] = {
        hash: thinkReplayHash(rest.think),
        replay,
      };
      stripped ??= [...content];
      stripped[index] = rest;
      return;
    }
    const toolCall = part?.tool_call;
    if (toolCall == null || toolCall.providerItems == null) {
      return;
    }
    const { providerItems: items, ...rest } = toolCall;
    if (typeof rest.id === 'string' && rest.id !== '') {
      providerItems[rest.id] = items;
    }
    stripped ??= [...content];
    stripped[index] = { ...part, tool_call: rest };
  });
  if (stripped == null) {
    return undefined;
  }
  const kept =
    JSON.stringify(providerItems).length <= MAX_PROVIDER_ITEMS_CHARS ? providerItems : {};
  if (JSON.stringify(thinkItems).length <= MAX_THINK_REPLAY_CHARS) {
    Object.assign(kept, thinkItems);
  }
  return Object.keys(kept).length > 0
    ? { content: stripped, providerItems: kept }
    : { content: stripped };
}
