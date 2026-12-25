import {
  slackBotScopes,
  slackBotEvents,
  slackWorkspaceBotEvents,
  slackWorkspaceBotScopes,
  DEFAULT_CHANNEL_GATEWAY_POLICY,
} from 'librechat-data-provider';
import type { SlackChannelManifest, SlackWorkspaceManifest } from 'librechat-data-provider';
import { slackPublicURL } from './workspaces';
export type { SlackChannelManifest, SlackWorkspaceManifest } from 'librechat-data-provider';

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
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      slash_commands: [
        {
          command: '/agent',
          description: 'Switch or view your active LibreChat agent',
          usage_hint: '[agent name | reset]',
          ...(!socket ? { url: `${gateway}/slack/commands/${binding}` } : {}),
        },
      ],
      shortcuts: SLACK_MESSAGE_SHORTCUTS.map((item) => ({ ...item })),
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

const SLACK_MESSAGE_SHORTCUTS: NonNullable<SlackChannelManifest['features']['shortcuts']> = [
  {
    name: 'Ask LibreChat',
    type: 'message',
    callback_id: 'librechat_ask',
    description: 'Ask your LibreChat agent about this message',
  },
  {
    name: 'Summarize thread',
    type: 'message',
    callback_id: 'librechat_summarize_thread',
    description: 'Summarize this Slack thread with your LibreChat agent',
  },
];

function httpsBaseUrl(value: string, label: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} requires an HTTPS URL without credentials or query`);
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Declarative installation manifest for a Shared Slack App.
 * Without `appId`, omits webhook URLs so Slack's `new_app=1` wizard creates the app before Slack
 * assigns an app ID; with `appId` and HTTPS callback bases, includes the tenant/app webhook routes.
 */
export function buildSlackWorkspaceManifest(input: {
  name?: string;
  redirectUri: string;
  nativeSessions?: boolean;
  tenantId?: string;
  appId?: string;
  eventsBaseUrl?: string;
  interactionsBaseUrl?: string;
  commandsBaseUrl?: string;
}): SlackWorkspaceManifest {
  const sessions = input.nativeSessions ?? DEFAULT_CHANNEL_GATEWAY_POLICY.nativeSessions;
  const redirectUri = slackPublicURL(input.redirectUri).toString();
  const title = input.name?.trim() || 'LibreChat';
  const { name, description } = titlePrefix(title);
  let webhooks:
    | {
        event_subscriptions: { bot_events: string[]; request_url: string };
        interactivity: { is_enabled: true; request_url: string };
      }
    | undefined;
  let slashCommands: SlackWorkspaceManifest['features']['slash_commands'];
  if (input.appId !== undefined) {
    if (!input.tenantId || !input.eventsBaseUrl || !input.interactionsBaseUrl) {
      throw new Error(
        'Shared Slack app webhook manifest requires tenantId, eventsBaseUrl, and interactionsBaseUrl',
      );
    }
    const eventsBase = httpsBaseUrl(input.eventsBaseUrl, 'Slack events URL');
    const interactionsBase = httpsBaseUrl(input.interactionsBaseUrl, 'Slack interactivity URL');
    const binding = `${encodeURIComponent(input.tenantId)}/${encodeURIComponent(input.appId)}`;
    webhooks = {
      event_subscriptions: {
        bot_events: slackWorkspaceBotEvents(sessions),
        request_url: `${eventsBase}/${binding}`,
      },
      interactivity: {
        is_enabled: true,
        request_url: `${interactionsBase}/${binding}`,
      },
    };
    if (input.commandsBaseUrl) {
      const commandsBase = httpsBaseUrl(input.commandsBaseUrl, 'Slack commands URL');
      slashCommands = [
        {
          command: '/agent',
          description: 'Switch or view your active LibreChat agent',
          usage_hint: '[agent name | reset]',
          url: `${commandsBase}/${binding}`,
        },
      ];
    }
  }
  return {
    display_information: { name },
    features: {
      bot_user: { display_name: botDisplayName(title) },
      ...(sessions ? { agent_view: { agent_description: description } } : {}),
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      ...(slashCommands ? { slash_commands: slashCommands } : {}),
      ...(webhooks ? { shortcuts: SLACK_MESSAGE_SHORTCUTS.map((item) => ({ ...item })) } : {}),
    },
    oauth_config: {
      redirect_urls: [redirectUri],
      scopes: {
        bot: slackWorkspaceBotScopes(sessions),
      },
    },
    settings: {
      socket_mode_enabled: false,
      ...webhooks,
      org_deploy_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
