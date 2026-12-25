import { z } from 'zod';
import {
  channelLinkMessage,
  isSlackConversationId,
  isSlackReplyURL,
  sanitizeSlackActorHandle,
  workspaceIdentityChannelId,
} from 'librechat-data-provider';
import type {
  ChannelLinkView,
  ChannelLinkTicket,
  ChannelRunAdmission,
} from 'librechat-data-provider';
import type { SlackClient, SlackBlocks } from './slack';
import type { ChannelBundle, Logger } from './types';
import type { ChannelClient } from './client';
import { UNDELIVERED, sendNotice, sendPrivate, told } from './notice';
import { expectedServiceFailure } from './transport';
import { logger } from './types';

const confirmationSchema = z
  .object({ linkId: z.string().min(1), revision: z.string().min(1) })
  .strict();

export function safePrivateURL(raw: string): boolean {
  if (raw.length > 2048 || /[<>|\p{Cc}\p{Cf}]/u.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

export function safeIdentityTicket(
  ticket: Pick<ChannelLinkTicket, 'url' | 'expiresAtMs'>,
  now = Date.now(),
): boolean {
  try {
    const url = new URL(ticket.url);
    if (
      ticket.expiresAtMs <= now ||
      url.search ||
      !url.pathname.endsWith('/channels/link') ||
      !/^#[A-Za-z0-9_-]{43}$/.test(url.hash)
    )
      return false;
    url.hash = '';
    return safePrivateURL(url.toString());
  } catch {
    return false;
  }
}

export function validActorView(
  view: ChannelLinkView | null,
  tenantId: string,
  actorId: string,
  bundle: ChannelBundle,
  now = Date.now(),
): view is ChannelLinkView {
  if (!view) return false;
  const identity = view.identity;
  if (
    identity?.tenantId !== tenantId ||
    identity.teamId !== bundle.channel.slack.teamId ||
    identity.externalUserId !== actorId ||
    !view.linkId ||
    !view.revision ||
    view.expiresAtMs <= now
  )
    return false;
  if (view.scope === 'workspace') {
    return (
      identity.appId === bundle.channel.slack.appId &&
      identity.channelId ===
        workspaceIdentityChannelId(bundle.channel.slack.teamId, bundle.channel.slack.appId)
    );
  }
  if (view.state === 'active') {
    return !identity.appId || identity.appId === bundle.channel.slack.appId;
  }
  return (
    identity.channelId === bundle.channel.channelId &&
    identity.agentId === bundle.agent.id &&
    identity.channelRevision === bundle.channel.revision
  );
}

type Button = { label: string; action: string; value?: string; url?: string };

function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function noticeBlocks(text: string, button?: Button): SlackBlocks {
  const blocks: SlackBlocks = [{ type: 'section', text: { type: 'plain_text', text } }];
  if (button)
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: button.label },
          action_id: button.action,
          ...(button.value ? { value: button.value } : {}),
          ...(button.url ? { url: button.url } : {}),
        },
      ],
    });
  return blocks;
}

function safeAccountLabel(label: string | undefined): label is string {
  return !!label?.trim() && [...label].length <= 200 && !/[@\p{Cc}\p{Cf}]/u.test(label);
}

export class IdentityFlow {
  constructor(
    private readonly client: ChannelClient,
    private readonly slack: SlackClient,
    private readonly log: Logger = logger,
  ) {}

  async open(
    actorId: string,
    value: string,
    responseUrl: string | undefined,
    signal?: AbortSignal,
    fallbackHandle?: string,
  ): Promise<void> {
    if (!responseUrl) return;
    if (!isSlackReplyURL(responseUrl)) throw new TypeError('Invalid Slack reply');
    const reference = z
      .object({ linkId: z.string().min(1).max(256), attempt: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(JSON.parse(value));
    const actorHandle = sanitizeSlackActorHandle(fallbackHandle);
    await this.client.identity(
      actorId,
      '/reply',
      { ...reference, responseUrl, ...(actorHandle ? { actorHandle } : {}) },
      signal,
    );
  }

  private async replace(
    url: string | undefined,
    text: string,
    bundle: ChannelBundle,
    channelId: string,
    actorId: string,
    signal?: AbortSignal,
    blocks?: SlackBlocks,
    thread?: string,
  ) {
    if (url && isSlackReplyURL(url)) {
      try {
        await this.slack.replacePrivateReply(
          url,
          { text, blocks: blocks ?? [{ type: 'section', text: { type: 'plain_text', text } }] },
          signal,
        );
        return;
      } catch {
        /* Consent is authoritative; use a fresh private notice when replacement fails. */
      }
    }
    await this.answer(channelId, actorId, text, bundle, undefined, signal, thread);
  }

  /** Answers the person: see `sendNotice` for where the answer goes. */
  private answer(
    channelId: string,
    actorId: string,
    text: string,
    bundle: ChannelBundle,
    button?: Button,
    signal?: AbortSignal,
    thread?: string,
  ): Promise<boolean> {
    return sendNotice(
      this.slack,
      bundle.credentials.botToken,
      {
        channel: channelId,
        user: actorId,
        text: escaped(text),
        blocks: noticeBlocks(text, button),
        thread,
      },
      this.log,
      signal,
    );
  }

  /** Feedback on a button the person pressed: a private reply beside it. */
  async notify(
    channelId: string,
    actorId: string,
    text: string,
    bundle: ChannelBundle,
    button?: Button,
    signal?: AbortSignal,
    /** The thread the note belongs to; without one it appears in the main conversation. */
    threadTs?: string,
  ): Promise<void> {
    await this.slack.ephemeral(
      bundle.credentials.botToken,
      this.reply(channelId, actorId, text, button, threadTs),
      signal,
    );
  }

  /** Like `notify`, for what the person acts on or looks up again: see `sendPrivate`. */
  async keep(
    channelId: string,
    actorId: string,
    text: string,
    bundle: ChannelBundle,
    button?: Button,
    signal?: AbortSignal,
    threadTs?: string,
  ): Promise<void> {
    await sendPrivate(
      this.slack,
      bundle.credentials.botToken,
      this.reply(channelId, actorId, text, button, threadTs),
      signal,
    );
  }

  private reply(
    channel: string,
    user: string,
    text: string,
    button?: Button,
    threadTs?: string,
  ): Parameters<SlackClient['ephemeral']>[1] {
    return {
      channel,
      user,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      text: escaped(text),
      blocks: noticeBlocks(text, button),
    };
  }

  /** Only this user sees it. Their message was not run and is not kept, so they send it again. */
  async promptSignIn(
    channelId: string,
    actorId: string,
    url: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    thread?: string,
  ): Promise<boolean> {
    if (!safePrivateURL(url)) throw new Error('Invalid sign-in address');
    return this.answer(
      channelId,
      actorId,
      `This bot needs its own sign-in to act as you while you are not in ${this.client.config.APP_TITLE}. Yours is missing or has ended. Sign in, then send your message again.`,
      bundle,
      { label: 'Sign in', action: 'channel_sign_in_open', url },
      signal,
      thread,
    );
  }

  /** The person's message was not run, and no later try of it would be. */
  refused(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    thread?: string,
  ): Promise<boolean> {
    return this.answer(
      channelId,
      actorId,
      `${this.client.config.APP_TITLE} could not accept this message, so it was not run. Ask your ${this.client.config.APP_TITLE} administrator to check this Slack connection.`,
      bundle,
      undefined,
      signal,
      thread,
    );
  }

  private unavailable(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    thread?: string,
  ) {
    return this.answer(
      channelId,
      actorId,
      'This account-link action is stale or unavailable. Retry your mention to check your own account link. The original request was not run.',
      bundle,
      undefined,
      signal,
      thread,
    );
  }

  private async withAvailability<T>(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
    thread?: string,
  ): Promise<T | 'link_unavailable' | typeof UNDELIVERED> {
    try {
      return await work();
    } catch (error) {
      if (!expectedServiceFailure(error)) throw error;
      const sent = await this.unavailable(channelId, actorId, bundle, signal, thread);
      return sent ? 'link_unavailable' : UNDELIVERED;
    }
  }

  async prompt(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    options?: {
      pendingPrompt?: ChannelRunAdmission;
      attachments?: true;
      fallbackHandle?: string;
      /** Thread of the person's message. */
      thread?: string;
    },
  ): Promise<
    | 'asked_to_link'
    | 'asked_to_confirm'
    | 'not_authorized'
    | 'link_unavailable'
    | typeof UNDELIVERED
  > {
    const thread = options?.thread;
    const unavailable = () =>
      told(this.unavailable(channelId, actorId, bundle, signal, thread), 'link_unavailable');
    const work = async () => {
      const current = await this.client.identity<ChannelLinkView | null>(
        actorId,
        '',
        undefined,
        signal,
      );
      if (!current.ok) return unavailable();
      const view = current.value;
      if (view?.state === 'accepted') {
        if (
          !validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle) ||
          !safeAccountLabel(view.accountLabel)
        )
          throw new Error('Accepted account identity cannot be safely confirmed');
        const message = channelLinkMessage(view);
        const sent = sendNotice(
          this.slack,
          bundle.credentials.botToken,
          { channel: channelId, user: actorId, thread, ...message },
          this.log,
          signal,
        );
        return told(sent, 'asked_to_confirm');
      }
      if (view?.state === 'active') {
        if (!validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle))
          throw new Error('Channel account link changed');
        const sent = this.answer(
          channelId,
          actorId,
          'Your account is linked, but this channel has not authorized this request. Check your channel access with its owner, then retry your mention.',
          bundle,
          undefined,
          signal,
          thread,
        );
        return told(sent, 'not_authorized');
      }
      const userInfo = await this.slack.getUserInfo(bundle.credentials.botToken, actorId, signal);
      const actorHandle =
        (userInfo.ok
          ? (sanitizeSlackActorHandle(userInfo.user.handle) ??
            sanitizeSlackActorHandle(userInfo.user.displayName))
          : undefined) ?? sanitizeSlackActorHandle(options?.fallbackHandle);
      const originExternalChannelId = isSlackConversationId(channelId) ? channelId : undefined;
      const ticketPayload: Record<string, unknown> = {
        ...(actorHandle ? { actorHandle } : {}),
        ...(originExternalChannelId ? { originExternalChannelId } : {}),
        ...(options?.pendingPrompt
          ? {
              pendingPrompt: {
                eventId: options.pendingPrompt.eventId,
                externalChannelId: options.pendingPrompt.externalChannelId,
                externalThreadKey: options.pendingPrompt.externalThreadKey,
                externalMessageKey: options.pendingPrompt.externalMessageKey,
                actor: options.pendingPrompt.actor,
                input: options.pendingPrompt.input,
                ...(options.attachments ? { attachments: true as const } : {}),
              },
            }
          : {}),
      };
      const issued = await this.client.identity<ChannelLinkTicket>(
        actorId,
        '/ticket',
        ticketPayload,
        signal,
      );
      if (!issued.ok) return unavailable();
      const ticket = issued.value;
      if (!safeIdentityTicket(ticket)) throw new Error('Invalid private account-link ticket');
      const connect = `Connect your ${this.client.config.APP_TITLE} account to use this bot.`;
      let promptText = connect;
      if (options?.pendingPrompt && options.attachments) {
        promptText = `${connect} Your message text will run automatically once you confirm (attached Slack files are not read).`;
      } else if (options?.pendingPrompt) {
        promptText = `${connect} Your message will run automatically once you confirm.`;
      }
      const sent = this.answer(
        channelId,
        actorId,
        promptText,
        bundle,
        {
          label: 'Link account',
          action: 'channel_link_open',
          url: ticket.url,
          value: JSON.stringify({ linkId: ticket.linkId, attempt: ticket.attempt }),
        },
        signal,
        thread,
      );
      return told(sent, 'asked_to_link');
    };
    return this.withAvailability(channelId, actorId, bundle, signal, work, thread);
  }

  async confirm(
    channelId: string,
    actorId: string,
    value: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    responseUrl?: string,
    fallbackHandle?: string,
    thread?: string,
  ): Promise<void> {
    if (value.length > 1024) throw new Error('Invalid account confirmation reference');
    const confirmation = confirmationSchema.parse(JSON.parse(value));
    const actorHandle = sanitizeSlackActorHandle(fallbackHandle);
    const work = async () => {
      const current = await this.client.identity<ChannelLinkView | null>(
        actorId,
        '',
        undefined,
        signal,
      );
      if (!current.ok) return this.unavailable(channelId, actorId, bundle, signal, thread);
      const view = current.value;
      if (
        view?.state === 'active' &&
        view.linkId === confirmation.linkId &&
        validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle)
      ) {
        const message = channelLinkMessage(view);
        await this.replace(
          responseUrl,
          message.text,
          bundle,
          channelId,
          actorId,
          signal,
          message.blocks,
          thread,
        );
        return;
      }
      if (
        !validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle) ||
        view.linkId !== confirmation.linkId ||
        view.revision !== confirmation.revision ||
        view.state !== 'accepted'
      ) {
        return this.replace(
          responseUrl,
          'This confirmation is stale or unavailable. Mention the bot again to check your account link.',
          bundle,
          channelId,
          actorId,
          signal,
          undefined,
          thread,
        );
      }
      const result = await this.client.identity<ChannelLinkView>(
        actorId,
        '/confirm',
        { ...confirmation, ...(actorHandle ? { actorHandle } : {}) },
        signal,
      );
      if (!result.ok) return this.unavailable(channelId, actorId, bundle, signal, thread);
      const confirmed = result.value;
      if (
        !validActorView(confirmed, this.client.config.CHANNEL_TENANT_ID, actorId, bundle) ||
        confirmed.linkId !== confirmation.linkId ||
        confirmed.state !== 'active'
      )
        throw new Error('Account confirmation not committed');
      const message = channelLinkMessage(confirmed);
      await this.replace(
        responseUrl,
        message.text,
        bundle,
        channelId,
        actorId,
        signal,
        message.blocks,
        thread,
      );
    };
    await this.withAvailability(channelId, actorId, bundle, signal, work, thread);
  }
}
