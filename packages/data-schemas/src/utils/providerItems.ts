import { createHash } from 'crypto';

type ContentPart = {
  type?: string;
  think?: unknown;
  provider_replay?: unknown;
  tool_call?: Record<string, unknown>;
} | null;

/** Key of the signed reasoning of the `think` part at a content index. */
export const THINK_REPLAY_KEY_PREFIX = 'think:';

/** Key prefix of tool-call provider items at a content index (`tool:<index>:<callId>`). */
export const TOOL_CALL_ITEMS_KEY_PREFIX = 'tool:';

/** Builds the disambiguated storage key for a tool-call part's provider items. */
export function toolCallProviderItemKey(index: number, id: string): string {
  return `${TOOL_CALL_ITEMS_KEY_PREFIX}${index}:${id}`;
}

const PROVIDER_ITEMS_PATH = 'providerItems.';
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeToolCallKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key !== '' &&
    !key.includes('.') &&
    !key.startsWith('$') &&
    !key.includes('\0') &&
    !key.startsWith(THINK_REPLAY_KEY_PREFIX) &&
    !UNSAFE_MAP_KEYS.has(key)
  );
}

/** Drops the provider items a caller put on a message update, as the field or as paths into it. */
export function deleteProviderItemsFields(update: Record<string, unknown>): void {
  for (const key of Object.keys(update)) {
    if (key === 'providerItems' || key.startsWith(PROVIDER_ITEMS_PATH)) {
      delete update[key];
    }
  }
}

/** Keeps a message document far below the MongoDB size limit (2 MB UTF-8 budget); over it no items are kept, so every later turn restores the rounds the same way. */
export const MAX_PROVIDER_ITEMS_CHARS = 2_000_000;

/** Keeps a message document far below the MongoDB size limit (2 MB UTF-8 budget); over it no reasoning is kept, so every later turn sees the same hole. */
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
 *   by tool call id; items of a call without a safe id are dropped;
 * - `think.provider_replay` (signed Anthropic / Bedrock reasoning blocks), keyed by
 *   `think:<content index>` together with a hash of the part's text, so a reasoning part that
 *   was edited afterwards is not replayed.
 * @returns the content without them, and the items when any are kept; undefined when the content
 *          has none
 */
export function splitProviderItems(
  content: unknown,
):
  | { content: unknown[]; providerItems?: Record<string, unknown>; overflowed?: boolean }
  | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const providerItems: Record<string, unknown> = {};
  const thinkItems: Record<string, ThinkReplayItem> = {};
  let stripped: unknown[] | undefined;
  content.forEach((part: ContentPart, index) => {
    if (part == null || typeof part !== 'object') {
      return;
    }
    if (part.type === 'think' && part.provider_replay != null) {
      const { provider_replay: replay, ...rest } = part;
      thinkItems[`${THINK_REPLAY_KEY_PREFIX}${index}`] = {
        hash: thinkReplayHash(rest.think),
        replay,
      };
      stripped ??= [...content];
      stripped[index] = rest;
      return;
    }
    const toolCall = part.tool_call;
    if (toolCall == null || typeof toolCall !== 'object' || toolCall.providerItems == null) {
      return;
    }
    const { providerItems: items, ...rest } = toolCall;
    if (isSafeToolCallKey(rest.id)) {
      providerItems[toolCallProviderItemKey(index, rest.id)] = items;
    }
    stripped ??= [...content];
    stripped[index] = { ...part, tool_call: rest };
  });
  if (stripped == null) {
    return undefined;
  }
  const toolBytes =
    Object.keys(providerItems).length > 0
      ? Buffer.byteLength(JSON.stringify(providerItems), 'utf8')
      : 0;
  const thinkBytes =
    Object.keys(thinkItems).length > 0 ? Buffer.byteLength(JSON.stringify(thinkItems), 'utf8') : 0;
  const keepTools = toolBytes > 0 && toolBytes <= MAX_PROVIDER_ITEMS_CHARS;
  const keepThink = thinkBytes > 0 && thinkBytes <= MAX_THINK_REPLAY_CHARS;
  const kept: Record<string, unknown> = {};
  let overflowed = toolBytes > MAX_PROVIDER_ITEMS_CHARS || thinkBytes > MAX_THINK_REPLAY_CHARS;
  if (keepTools && keepThink) {
    if (toolBytes + thinkBytes <= MAX_PROVIDER_ITEMS_CHARS) {
      Object.assign(kept, providerItems, thinkItems);
    } else {
      overflowed = true;
    }
  } else if (keepTools) {
    Object.assign(kept, providerItems);
  } else if (keepThink) {
    Object.assign(kept, thinkItems);
  }
  return Object.keys(kept).length > 0
    ? { content: stripped, providerItems: kept }
    : { content: stripped, ...(overflowed && { overflowed: true }) };
}

/**
 * Merges newly captured provider items onto an existing stored map while enforcing the
 * combined 2 MB UTF-8 budget across paused/resumed saves. Returns `undefined` when the
 * accumulated map exceeds the cap so the caller unsets `providerItems` deterministically.
 */
export function mergeProviderItemsWithinBudget(
  existing: unknown,
  incoming: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = {};
  if (existing != null && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const [key, value] of Object.entries(existing as Record<string, unknown>)) {
      if (!UNSAFE_MAP_KEYS.has(key)) {
        merged[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (!UNSAFE_MAP_KEYS.has(key)) {
      merged[key] = value;
    }
  }
  return Buffer.byteLength(JSON.stringify(merged), 'utf8') <= MAX_PROVIDER_ITEMS_CHARS
    ? merged
    : undefined;
}
