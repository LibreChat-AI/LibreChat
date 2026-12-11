import type { ReasoningItem, ReasoningItemParam } from '../responses/types';

// Anthropic gives redacted blocks a single data field. Keep the host item ID next to its
// authenticated ciphertext. Only the Responses host can authorize and open this receipt.
const prefix = 'lc_messages_1.';
const idPattern = /^rs_[a-f\d]{32}$/;
const tokenPattern = /^lc_reason_1\.v1:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$/;
const limit = 1_400_000;
export interface RedactedThinking {
  type: 'redacted_thinking';
  data: string;
}
export function redactReasoning(item: ReasoningItem): RedactedThinking | undefined {
  if (
    !item.encrypted_content ||
    !idPattern.test(item.id) ||
    !tokenPattern.test(item.encrypted_content)
  )
    return;
  return {
    type: 'redacted_thinking',
    data:
      prefix + Buffer.from(JSON.stringify([item.id, item.encrypted_content])).toString('base64url'),
  };
}
export function restoreReasoning(data: string): ReasoningItemParam {
  if (data.length < limit && data.startsWith(prefix)) {
    const encoded = data.slice(prefix.length);
    if (/^[A-Za-z0-9_-]+$/.test(encoded)) {
      const decoded = Buffer.from(encoded, 'base64url');
      if (decoded.toString('base64url') === encoded) {
        let pair: unknown;
        try {
          pair = JSON.parse(decoded.toString('utf8'));
        } catch {
          /* Rejected below. */
        }
        if (
          Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === 'string' &&
          idPattern.test(pair[0]) &&
          typeof pair[1] === 'string' &&
          tokenPattern.test(pair[1])
        ) {
          return { type: 'reasoning', id: pair[0], summary: [], encrypted_content: pair[1] };
        }
      }
    }
  }
  throw new TypeError('Invalid or unsupported redacted thinking receipt.');
}
