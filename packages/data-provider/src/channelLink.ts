import type { ChannelLinkView } from './types/channelIdentity';

/** Slack response capabilities expire 30 minutes after the signed interaction. */
export const SLACK_REPLY_LIFETIME_MS = 30 * 60_000;

/** Minimum interval between sliding-expiration writes for active Slack links (1 day). */
export const SLACK_LINK_SLIDE_INTERVAL_MS = 24 * 60 * 60_000;

/** Synthetic channelId prefix for workspace-scoped Slack identity records. */
export const SLACK_WORKSPACE_CHANNEL_PREFIX = 'workspace:';

const MAX_ACTOR_HANDLE_POINTS = 80;

export function workspaceIdentityChannelId(teamId: string, appId: string): string {
  return `${SLACK_WORKSPACE_CHANNEL_PREFIX}${appId}:${teamId}`;
}

export function isWorkspaceIdentityChannelId(channelId: string): boolean {
  return channelId.startsWith(SLACK_WORKSPACE_CHANNEL_PREFIX);
}

/**
 * Sanitizes an untrusted Slack username/display name into a plain-text handle (without leading `@`).
 * Rejects control, bidi/format, mention, and mrkdwn characters.
 */
export function sanitizeSlackActorHandle(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^@+/, '').replace(/\s+/g, ' ').trim();
  if (!trimmed || /[@<>|&\p{Cc}\p{Cf}]/u.test(trimmed)) return undefined;
  const points = [...trimmed];
  return points.length > MAX_ACTOR_HANDLE_POINTS
    ? points.slice(0, MAX_ACTOR_HANDLE_POINTS).join('').trim() || undefined
    : trimmed;
}

/** Validates a Slack channel/DM ID safe for use in a `slack://channel?team=...&id=...` deep link. */
export function isSlackConversationId(raw: string | undefined): raw is string {
  return typeof raw === 'string' && /^[CDG][A-Z0-9]{1,63}$/.test(raw);
}

/** A Slack message permalink as `chat.getPermalink` returns it: https on a slack.com host. */
export function isSlackPermalink(raw: string | undefined): raw is string {
  if (!raw || raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    const host = url.hostname;
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      (host === 'slack.com' || host.endsWith('.slack.com'))
    );
  } catch {
    return false;
  }
}

export function isSlackReplyURL(raw: string): boolean {
  if (raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' &&
      ['hooks.slack.com', 'hooks.slack-gov.com'].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      /^\/actions\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function channelLinkMessage(view: ChannelLinkView) {
  const active = view.state === 'active';
  const unavailable = view.state === 'unavailable';
  const label = view.accountLabel?.trim();
  const handle = sanitizeSlackActorHandle(view.actorHandle);
  if (
    !active &&
    !unavailable &&
    (view.state !== 'accepted' ||
      !label ||
      [...label].length > 200 ||
      /[@\p{Cc}\p{Cf}]/u.test(label))
  )
    throw new TypeError('Invalid account confirmation');
  let text = handle ? `Connect @${handle} as ${label}?` : `Connect as ${label}?`;
  if (active) {
    if (view.replayed && view.replayedAttachments) {
      text = handle
        ? `✓ Connected @${handle}. Running your message now (attached Slack files are not read).`
        : '✓ Account connected. Running your message now (attached Slack files are not read).';
    } else if (view.replayed) {
      text = handle
        ? `✓ Connected @${handle}. Running your request now…`
        : '✓ Account connected. Running your request now…';
    } else {
      text = handle
        ? `✓ Connected @${handle}. Mention the bot again to send your request.`
        : '✓ Account connected. Mention the bot again to send your request.';
    }
  }
  if (unavailable)
    text = 'This account link is no longer available. Mention the bot again to connect.';
  const section = { type: 'section' as const, text: { type: 'plain_text' as const, text } };
  const buttonLabel = view.hasPendingPrompt ? 'Confirm & run request' : 'Confirm account';
  return {
    text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    blocks:
      active || unavailable
        ? [section]
        : [
            section,
            {
              type: 'actions' as const,
              elements: [
                {
                  type: 'button' as const,
                  text: { type: 'plain_text' as const, text: buttonLabel },
                  action_id: 'channel_link_confirm',
                  value: JSON.stringify({ linkId: view.linkId, revision: view.revision }),
                },
              ],
            },
          ],
  };
}
