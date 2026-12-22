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
import type { ChannelClient } from './client';
import type { ChannelBundle } from './types';
import { expectedServiceFailure } from './transport';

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

function safeAccountLabel(label: string | undefined): label is string {
  return !!label?.trim() && [...label].length <= 200 && !/[@\p{Cc}\p{Cf}]/u.test(label);
}

export class IdentityFlow {
  constructor(
    private readonly client: ChannelClient,
    private readonly slack: SlackClient,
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
    await this.notify(channelId, actorId, text, bundle, undefined, signal);
  }

  async notify(
    channelId: string,
    actorId: string,
    text: string,
    bundle: ChannelBundle,
    button?: { label: string; action: string; value?: string; url?: string },
    signal?: AbortSignal,
    /** The thread the note belongs to; without one it appears in the main conversation. */
    threadTs?: string,
  ): Promise<void> {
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
    await this.slack.ephemeral(
      bundle.credentials.botToken,
      {
        channel: channelId,
        user: actorId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
        blocks,
      },
      signal,
    );
  }

  /** Only this user sees it. Their message was not run and is not kept, so they send it again. */
  async promptSignIn(
    channelId: string,
    actorId: string,
    url: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!safePrivateURL(url)) throw new Error('Invalid sign-in address');
    await this.notify(
      channelId,
      actorId,
      'This bot needs its own sign-in to act as you while you are not in LibreChat. Yours is missing or has ended. Sign in, then send your message again.',
      bundle,
      { label: 'Sign in', action: 'channel_sign_in_open', url },
      signal,
    );
  }

  private unavailable(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ) {
    return this.notify(
      channelId,
      actorId,
      'This account-link action is stale or unavailable. Retry your mention to check your own account link. The original request was not run.',
      bundle,
      undefined,
      signal,
    );
  }

  private async withAvailability(
    channelId: string,
    actorId: string,
    bundle: ChannelBundle,
    signal: AbortSignal | undefined,
    work: () => Promise<void>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!expectedServiceFailure(error)) throw error;
      await this.unavailable(channelId, actorId, bundle, signal);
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
    },
  ): Promise<void> {
    return this.withAvailability(channelId, actorId, bundle, signal, async () => {
      const current = await this.client.identity<ChannelLinkView | null>(
        actorId,
        '',
        undefined,
        signal,
      );
      if (!current.ok) return this.unavailable(channelId, actorId, bundle, signal);
      const view = current.value;
      if (view?.state === 'accepted') {
        if (
          !validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle) ||
          !safeAccountLabel(view.accountLabel)
        )
          throw new Error('Accepted account identity cannot be safely confirmed');
        const message = channelLinkMessage(view);
        await this.slack.ephemeral(
          bundle.credentials.botToken,
          { channel: channelId, user: actorId, ...message },
          signal,
        );
        return;
      }
      if (view?.state === 'active') {
        if (!validActorView(view, this.client.config.CHANNEL_TENANT_ID, actorId, bundle))
          throw new Error('Channel account link changed');
        return this.notify(
          channelId,
          actorId,
          'Your account is linked, but this channel has not authorized this request. Check your channel access with its owner, then retry your mention.',
          bundle,
          undefined,
          signal,
        );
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
      if (!issued.ok) return this.unavailable(channelId, actorId, bundle, signal);
      const ticket = issued.value;
      if (!safeIdentityTicket(ticket)) throw new Error('Invalid private account-link ticket');
      let promptText = 'Connect your LibreChat account to use this bot.';
      if (options?.pendingPrompt && options.attachments) {
        promptText =
          'Connect your LibreChat account to use this bot. Your message text will run automatically once you confirm (attached Slack files are not read).';
      } else if (options?.pendingPrompt) {
        promptText =
          'Connect your LibreChat account to use this bot. Your message will run automatically once you confirm.';
      }
      await this.notify(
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
      );
    });
  }

  async confirm(
    channelId: string,
    actorId: string,
    value: string,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    responseUrl?: string,
    fallbackHandle?: string,
  ): Promise<void> {
    if (value.length > 1024) throw new Error('Invalid account confirmation reference');
    const confirmation = confirmationSchema.parse(JSON.parse(value));
    const actorHandle = sanitizeSlackActorHandle(fallbackHandle);
    return this.withAvailability(channelId, actorId, bundle, signal, async () => {
      const current = await this.client.identity<ChannelLinkView | null>(
        actorId,
        '',
        undefined,
        signal,
      );
      if (!current.ok) return this.unavailable(channelId, actorId, bundle, signal);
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
        );
      }
      const result = await this.client.identity<ChannelLinkView>(
        actorId,
        '/confirm',
        { ...confirmation, ...(actorHandle ? { actorHandle } : {}) },
        signal,
      );
      if (!result.ok) return this.unavailable(channelId, actorId, bundle, signal);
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
      );
    });
  }
}
