import type { UIActionResult } from '@mcp-ui/client';

/** Converts a legacy MCP-UI request into text the host can show before sending it. */
export function formatUIAction(result: UIActionResult): string | undefined {
  const limit = 8192;
  if (result?.type === 'prompt') {
    const prompt = result.payload?.prompt;
    return typeof prompt === 'string' && prompt.trim() && prompt.length <= limit
      ? prompt
      : undefined;
  }
  if (result?.type !== 'tool' && result?.type !== 'intent') return;

  const name = result.type === 'tool' ? result.payload?.toolName : result.payload?.intent;
  if (typeof name !== 'string' || name.length === 0 || name.length > limit) return;
  try {
    let remaining = limit;
    const params = JSON.stringify(
      result.payload.params ?? {},
      (key, value) => {
        remaining -= key.length + (typeof value === 'string' ? value.length : 1) + 1;
        if (remaining < 0) throw new RangeError('MCP UI request is too large');
        return value;
      },
      2,
    );
    const text = `Requested ${result.type}: ${name}\n\n${params}`;
    return text.length <= limit ? text : undefined;
  } catch {
    return undefined;
  }
}
