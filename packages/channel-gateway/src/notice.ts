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

/**
 * Answers of Slack that end a notice as well, though an answer to the person may still be tried
 * again or delivered another way after them.
 */
const NOTICE_REFUSALS: ReadonlySet<string> = new Set([
  'user_not_in_channel',
  'messages_tab_disabled',
  'restricted_action',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_thread_locked',
  'restricted_action_non_threadable_channel',
  'cannot_reply_to_message',
  'posting_to_channel_denied',
  'app_access_restricted',
  'ekm_access_denied',
  'cannot_dm_bot',
  'user_disabled',
  'user_not_visible',
  'users_not_found',
  'invalid_users',
  'msg_too_long',
  'msg_blocks_too_long',
  'not_allowed_token_type',
  'team_access_not_granted',
]);

/** Why Slack refused a message for good; undefined when it may still arrive or did arrive. */
export function refusal(error: unknown): string | undefined {
  if (!(error instanceof SlackWriteError)) return undefined;
  if (error.outcome === 'permanent') return error.platform || 'rejected';
  return NOTICE_REFUSALS.has(error.platform) ? error.platform : undefined;
}

/**
 * A message only one person may read. In a direct chat a normal message is just as private, and
 * Slack keeps it; elsewhere it is a private reply.
 */
export async function sendPrivate(
  slack: SlackClient,
  token: string,
  { user, ...message }: Parameters<SlackClient['ephemeral']>[1],
  signal?: AbortSignal,
): Promise<void> {
  if (isDirectMessage(message.channel)) await slack.postMessage(token, message, signal);
  else await slack.ephemeral(token, { ...message, user }, signal);
}

const about = (channel: string): string =>
  `About your message in ${isDirectMessage(channel) ? 'another conversation' : `<#${channel}>`}:`;
/** The most the line above a redirected notice takes, for whoever has to stay below a limit. */
export const ABOUT_BYTES = 200;

/** Slack's word for a message no chat takes, so that sending it elsewhere is no use. */
const TOO_LONG: ReadonlySet<string> = new Set(['msg_too_long', 'msg_blocks_too_long']);

export type NoticeOutcome = 'sent' | 'refused' | 'too_long';

/**
 * Says a notice Slack refused where the person wrote in their own chat with the app, which only
 * they read.
 */
export async function redirect(
  slack: SlackClient,
  token: string,
  { channel, user, text, blocks }: Notice,
  refused: string,
  log: Logger,
  signal?: AbortSignal,
): Promise<NoticeOutcome> {
  try {
    const own = await slack.openConversation(token, user, signal);
    if (!isDirectMessage(own)) {
      log.warn('slack_notice_undelivered', { reason: 'no_direct_message' });
      return 'refused';
    }
    // The refusal came from this very chat, so there is nowhere else to say it.
    if (own === channel) {
      log.warn('slack_notice_undelivered', { reason: refused });
      return 'refused';
    }
    await slack.postMessage(
      token,
      {
        channel: own,
        text,
        // Text too long for a block goes out as it is.
        ...(blocks || text.length <= 3000
          ? {
              blocks: [
                {
                  type: 'context',
                  elements: [{ type: 'mrkdwn', text: about(channel) }],
                },
                ...(blocks ?? [{ type: 'section', text: { type: 'plain_text', text } }]),
              ],
            }
          : {}),
      },
      signal,
    );
    return 'sent';
  } catch (error) {
    const reason = refusal(error);
    if (!reason) throw error;
    log.warn('slack_notice_undelivered', { reason });
    return TOO_LONG.has(reason) ? 'too_long' : 'refused';
  }
}

/**
 * A direct message is answered with a normal message, which Slack keeps and always delivers.
 * A channel gets a private reply, and never a message everyone reads, since a notice can carry
 * an account-link ticket. One Slack refuses for good goes to the person's own chat with the app.
 *
 * A notice too long for any chat is not tried there. A failure that is not a refusal is thrown,
 * also one that leaves open whether Slack received it: a notice is better said twice than never.
 */
export async function deliverNotice(
  slack: SlackClient,
  token: string,
  notice: Notice,
  log: Logger,
  signal?: AbortSignal,
): Promise<NoticeOutcome> {
  signal?.throwIfAborted();
  const { channel, user, text, blocks, thread, channelThread } = notice;
  const direct = isDirectMessage(channel);
  const threadTs = direct ? thread : channelThread;
  let refused: string;
  try {
    await sendPrivate(
      slack,
      token,
      {
        channel,
        user,
        text,
        ...(blocks ? { blocks } : {}),
        ...(threadTs ? { thread_ts: threadTs } : {}),
      },
      signal,
    );
    return 'sent';
  } catch (error) {
    const reason = refusal(error);
    if (!reason) throw error;
    log.warn('slack_private_reply_refused', { reason });
    if (TOO_LONG.has(reason)) return 'too_long';
    refused = reason;
  }
  return redirect(slack, token, notice, refused, log, signal);
}

/** `deliverNotice` for a notice of our own words: whether it was sent. */
export async function sendNotice(...notice: Parameters<typeof deliverNotice>): Promise<boolean> {
  return (await deliverNotice(...notice)) === 'sent';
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
