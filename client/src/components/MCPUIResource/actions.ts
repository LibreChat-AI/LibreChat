import type { UIActionResult } from '@mcp-ui/client';

export const OVERSIZED_UI_ACTION = Symbol('oversized UI action');

/** Converts a legacy MCP-UI request into text the host can show before sending it. */
export function formatUIAction(
  result: UIActionResult,
  limit: number,
): string | typeof OVERSIZED_UI_ACTION | undefined {
  if (result?.type === 'prompt') {
    const prompt = result.payload?.prompt;
    if (typeof prompt !== 'string') return;
    if (prompt.length > limit) return OVERSIZED_UI_ACTION;
    return prompt.trim() ? prompt : undefined;
  }
  if (result?.type !== 'tool' && result?.type !== 'intent') return;

  const name = result.type === 'tool' ? result.payload?.toolName : result.payload?.intent;
  if (typeof name !== 'string' || name.length === 0) return;
  if (name.length > limit) return OVERSIZED_UI_ACTION;
  const prefix = `Requested ${result.type}: ${name}\n\n`;
  if (prefix.length > limit) return OVERSIZED_UI_ACTION;
  try {
    let remaining = limit - prefix.length;
    const params = JSON.stringify(result.payload.params ?? {}, function (key, value: unknown) {
      const array = Array.isArray(this);
      if (
        !array &&
        (value === undefined || typeof value === 'function' || typeof value === 'symbol')
      ) {
        return value;
      }
      // Count only characters guaranteed to appear in JSON. Array indexes
      // and omitted object entries do not appear in the serialized value.
      remaining -= (array ? 0 : key.length) + (typeof value === 'string' ? value.length : 1);
      if (remaining < 0) throw OVERSIZED_UI_ACTION;
      return value;
    });
    const text = prefix + params;
    return text.length <= limit ? text : OVERSIZED_UI_ACTION;
  } catch (error) {
    return error === OVERSIZED_UI_ACTION ? OVERSIZED_UI_ACTION : undefined;
  }
}
