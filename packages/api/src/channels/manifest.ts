import {
  slackBotScopes,
  slackBotEvents,
  DEFAULT_CHANNEL_GATEWAY_POLICY,
} from 'librechat-data-provider';
import type { SlackChannelManifest } from 'librechat-data-provider';
export type { SlackChannelManifest } from 'librechat-data-provider';

function titlePrefix(title: string): { name: string; description: string } {
  let description = '';
  let name = '';
  let count = 0;
  for (const point of title) {
    description += point;
    if (++count === 35) name = description;
    if (count === 300) break;
  }
  return { name: name || description, description };
}

function botDisplayName(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+/, '');
  let end = normalized.length;
  while (normalized.charCodeAt(end - 1) === 95) end--;
  return normalized.slice(0, Math.min(end, 80)) || 'librechat_agent';
}

/** Declarative installation requirements only; generating a manifest grants no Slack access. */
export function buildSlackChannelManifest(input: {
  name: string;
  tenantId: string;
  channelId: string;
  transport?: 'socket_mode' | 'webhook';
  gatewayUrl?: string;
  /** The gateway's setting: Slack's agent view and its scope and stop event come only with it. */
  nativeSessions?: boolean;
}): SlackChannelManifest {
  const sessions = input.nativeSessions ?? DEFAULT_CHANNEL_GATEWAY_POLICY.nativeSessions;
  const socket = (input.transport ?? DEFAULT_CHANNEL_GATEWAY_POLICY.transport) === 'socket_mode';
  let gateway: string | undefined;
  if (!socket) {
    const url = new URL(input.gatewayUrl ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Webhook channels require an HTTPS gateway URL without credentials or query');
    }
    gateway = url.toString().replace(/\/+$/, '');
  }
  const binding = `${encodeURIComponent(input.tenantId)}/${encodeURIComponent(input.channelId)}`;
  const title = input.name.trim() || 'LibreChat';
  const { name, description } = titlePrefix(title);
  return {
    display_information: { name },
    features: {
      bot_user: { display_name: botDisplayName(title) },
      ...(sessions ? { agent_view: { agent_description: description } } : {}),
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    },
    oauth_config: {
      scopes: {
        bot: slackBotScopes(sessions),
      },
    },
    settings: {
      socket_mode_enabled: socket,
      event_subscriptions: {
        bot_events: slackBotEvents(sessions),
        ...(!socket ? { request_url: `${gateway}/slack/events/${binding}` } : {}),
      },
      interactivity: {
        is_enabled: true,
        ...(!socket ? { request_url: `${gateway}/slack/interactions/${binding}` } : {}),
      },
      org_deploy_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
