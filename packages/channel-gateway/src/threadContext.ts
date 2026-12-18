import type { SlackClient } from './slack';
import { SlackWriteError } from './slack';

const DEFAULT_MAX_MESSAGES = 30;
const DEFAULT_MAX_MESSAGE_CHARS = 2000;
const DEFAULT_MAX_TOTAL_CHARS = 12_000;

export interface ThreadContextMessage {
  ts: string;
  author: string;
  text: string;
}

export type ThreadContextFailureReason = 'missing_scope' | 'not_in_channel' | 'unavailable';

export type ThreadContextResult =
  | { ok: true; messages: ThreadContextMessage[]; truncated: boolean }
  | { ok: false; reason: ThreadContextFailureReason };

function clampText(raw: string, maxChars: number): { text: string; clipped: boolean } {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) return { text: cleaned, clipped: false };
  return { text: `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`, clipped: true };
}

/**
 * Reusable Slack thread reader via `conversations.replies`.
 * Part 2 seam: both the "Summarize thread" shortcut and downstream automatic thread-context
 * hydration share this bounded reader and graceful scope-failure handling.
 */
export async function fetchThreadMessages(
  slack: Pick<SlackClient, 'listThreadReplies'>,
  token: string,
  input: {
    channel: string;
    threadTs: string;
    limit?: number;
    maxMessageChars?: number;
    maxTotalChars?: number;
  },
  signal?: AbortSignal,
): Promise<ThreadContextResult> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? DEFAULT_MAX_MESSAGES)), 100);
  const maxMessageChars = Math.max(
    100,
    Math.trunc(input.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS),
  );
  const maxTotalChars = Math.max(500, Math.trunc(input.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS));
  try {
    // Request one extra message so we know whether the thread was truncated.
    const raw = await slack.listThreadReplies(
      token,
      { channel: input.channel, ts: input.threadTs, limit: Math.min(limit + 1, 100) },
      signal,
    );
    let truncated = raw.length > limit;
    const bounded = raw.slice(0, limit);
    const messages: ThreadContextMessage[] = [];
    let totalChars = 0;
    for (const msg of bounded) {
      const { text, clipped } = clampText(msg.text, maxMessageChars);
      if (!text) continue;
      if (totalChars + text.length > maxTotalChars) {
        truncated = true;
        break;
      }
      if (clipped) truncated = true;
      totalChars += text.length;
      const author = msg.user ?? (msg.bot_id ? `bot:${msg.bot_id}` : 'unknown');
      messages.push({ ts: msg.ts, author, text });
    }
    return { ok: true, messages, truncated };
  } catch (error) {
    if (error instanceof SlackWriteError) {
      if (error.platform === 'missing_scope') return { ok: false, reason: 'missing_scope' };
      if (error.platform === 'not_in_channel' || error.platform === 'channel_not_found')
        return { ok: false, reason: 'not_in_channel' };
    }
    return { ok: false, reason: 'unavailable' };
  }
}

/** Formats thread messages inside explicit untrusted-data delimiters for an agent prompt. */
export function formatThreadTranscript(
  messages: readonly ThreadContextMessage[],
  truncated = false,
): string {
  const lines = messages.map((msg) => `[${msg.author}]: ${msg.text}`);
  if (truncated) lines.push('[Earlier or longer messages were truncated.]');
  return `<slack_thread_context>\n${lines.join('\n')}\n</slack_thread_context>`;
}
