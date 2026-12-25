import type { SlackClient, SlackBlocks } from './slack';
import type { Logger } from './types';
import { SlackWriteError } from './slack';

/** Something the gateway says to one person, which nobody else may read. */
export interface Notice {
  channel: string;
  user: string;
  text: string;
  blocks?: SlackBlocks;
  /** Thread of the person's message, where a direct message is answered. */
  thread?: string;
  /** Thread a private channel reply belongs to; without one it shows in the channel. */
  channelThread?: string;
}

const ANSWERS_TTL_MS = 10 * 60_000;
const ANSWERS_MAX_ENTRIES = 5000;

/** In a direct message with the app nobody else reads along. */
export function isDirectMessage(channel: string): boolean {
  return channel.startsWith('D');
}

function refusal(error: unknown): string | undefined {
  if (!(error instanceof SlackWriteError) || error.outcome !== 'permanent') return undefined;
  return error.platform || 'rejected';
}

/**
 * Posts in a direct message. A write Slack may have carried out is never repeated, so only a
 * deferred one is thrown for the caller to try again.
 */
async function post(
  slack: SlackClient,
  token: string,
  message: Parameters<SlackClient['postMessage']>[1],
  log: Logger,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await slack.postMessage(token, message, signal);
  } catch (error) {
    if (!(error instanceof SlackWriteError) || error.outcome === 'retryable') throw error;
    const reason = refusal(error);
    if (reason) log.warn('slack_notice_undelivered', { reason });
    else log.warn('slack_notice_unconfirmed');
  }
}

/**
 * A direct message is answered with a normal message, which Slack keeps and always delivers.
 * A channel gets a private reply, and never a message everyone reads, since a notice can carry
 * an account-link ticket.
 */
export async function sendNotice(
  slack: SlackClient,
  token: string,
  notice: Notice,
  log: Logger,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const { channel, user, text, blocks, thread, channelThread } = notice;
  if (isDirectMessage(channel)) {
    await post(
      slack,
      token,
      { channel, text, ...(blocks ? { blocks } : {}), ...(thread ? { thread_ts: thread } : {}) },
      log,
      signal,
    );
    return;
  }
  try {
    await slack.ephemeral(
      token,
      {
        channel,
        user,
        text,
        ...(blocks ? { blocks } : {}),
        ...(channelThread ? { thread_ts: channelThread } : {}),
      },
      signal,
    );
  } catch (error) {
    const reason = refusal(error);
    if (!reason) throw error;
    log.warn('slack_private_reply_refused', { reason });
  }
}

/**
 * Events answered with a notice, so that Slack sending one again does not answer it twice. Held
 * by this process for longer than Slack's redelivery schedule; a failed answer is forgotten.
 */
export class Answers {
  private readonly entries = new Map<string, { work: Promise<unknown>; expiresAt: number }>();

  /** Runs `work` for a new key; a repeated one waits for the first and yields nothing. */
  async once<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    const now = Date.now();
    const known = this.entries.get(key);
    if (known && known.expiresAt > now) {
      await known.work;
      return undefined;
    }
    // Room is made only for a new key, so a repeated one is never dropped before it is found.
    for (const [entry, { expiresAt }] of this.entries) {
      if (expiresAt > now && this.entries.size < ANSWERS_MAX_ENTRIES) break;
      this.entries.delete(entry);
    }
    const running = work();
    this.entries.set(key, { work: running, expiresAt: now + ANSWERS_TTL_MS });
    try {
      return await running;
    } catch (error) {
      this.entries.delete(key);
      throw error;
    }
  }
}
