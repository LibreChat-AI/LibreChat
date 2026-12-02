import type { UIActionResult } from '@mcp-ui/client';

export const UI_ACTION_LIMIT = 8192;
export const OVERSIZED_UI_ACTION = Symbol('oversized UI action');

/** Converts a legacy MCP-UI request into text the host can show before sending it. */
export function formatUIAction(
  result: UIActionResult,
): string | typeof OVERSIZED_UI_ACTION | undefined {
  if (result?.type === 'prompt') {
    const prompt = result.payload?.prompt;
    if (typeof prompt !== 'string') return;
    if (prompt.length > UI_ACTION_LIMIT) return OVERSIZED_UI_ACTION;
    return prompt.trim() ? prompt : undefined;
  }
  if (result?.type !== 'tool' && result?.type !== 'intent') return;

  const name = result.type === 'tool' ? result.payload?.toolName : result.payload?.intent;
  if (typeof name !== 'string' || name.length === 0) return;
  if (name.length > UI_ACTION_LIMIT) return OVERSIZED_UI_ACTION;
  try {
    let remaining = UI_ACTION_LIMIT - name.length;
    const params = JSON.stringify(
      result.payload.params ?? {},
      (key, value) => {
        remaining -= key.length + (typeof value === 'string' ? value.length : 1) + 1;
        if (remaining < 0) throw OVERSIZED_UI_ACTION;
        return value;
      },
      2,
    );
    const text = `Requested ${result.type}: ${name}\n\n${params}`;
    return text.length <= UI_ACTION_LIMIT ? text : OVERSIZED_UI_ACTION;
  } catch (error) {
    return error === OVERSIZED_UI_ACTION ? OVERSIZED_UI_ACTION : undefined;
  }
}
