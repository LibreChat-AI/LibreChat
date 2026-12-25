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

/** What a delivery was decided as when Slack refused its notice for good. */
export const UNDELIVERED = 'notice_undelivered';

/** The decision for a notice `sendNotice` was asked to deliver. */
export async function told<T extends string>(
  sent: Promise<boolean>,
  decision: T,
): Promise<T | typeof UNDELIVERED> {
  return (await sent) ? decision : UNDELIVERED;
}

/** In a direct message with the app nobody else reads along. */
export function isDirectMessage(channel: string): boolean {
  return channel.startsWith('D');
}

function refusal(error: unknown): string | undefined {
  if (!(error instanceof SlackWriteError) || error.outcome !== 'permanent') return undefined;
  return error.platform || 'rejected';
}

/**
 * A direct message is answered with a normal message, which Slack keeps and always delivers.
 * A channel gets a private reply, and never a message everyone reads, since a notice can carry
 * an account-link ticket.
 *
 * Returns false when Slack refuses the notice for good. Every other failure is thrown, also one
 * that leaves open whether Slack received it: a notice is better said twice than never.
 */
export async function sendNotice(
  slack: SlackClient,
  token: string,
  notice: Notice,
  log: Logger,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const { channel, user, text, blocks, thread, channelThread } = notice;
  const direct = isDirectMessage(channel);
  const threadTs = direct ? thread : channelThread;
  const message = {
    channel,
    text,
    ...(blocks ? { blocks } : {}),
    ...(threadTs ? { thread_ts: threadTs } : {}),
  };
  try {
    if (direct) await slack.postMessage(token, message, signal);
    else await slack.ephemeral(token, { ...message, user }, signal);
    return true;
  } catch (error) {
    const reason = refusal(error);
    if (!reason) throw error;
    log.warn(direct ? 'slack_notice_undelivered' : 'slack_private_reply_refused', { reason });
    return false;
  }
}

/**
 * Events answered with a notice, so that Slack sending one again does not answer it twice. Held
 * by this process for longer than Slack's redelivery schedule; a failed answer is forgotten.
 */
export class Answers {
  private readonly entries = new Map<string, { work: Promise<unknown>; expiresAt: number }>();

  /** Lets the next `once` of a key answer again. */
  forget(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Runs `work` for a new key. A repeated one waits for the first and yields nothing, except that
   * a caller waiting on a notice Slack refused learns that too.
   */
  async once<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    const now = Date.now();
    const known = this.entries.get(key);
    if (known && known.expiresAt > now) {
      const first = await known.work;
      return first === UNDELIVERED ? (first as T) : undefined;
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
