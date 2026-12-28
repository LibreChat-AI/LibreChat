import { z } from 'zod';
import type {
  SlackAgentSwitchResult,
  SlackHomeAgent,
  SlackHomeSnapshot,
} from 'librechat-data-provider';
import type { PlainTextElement, PlainTextOption } from '@slack/types';
import type { SlackBlocks, SlackView } from './slack';

export const HOME_ACTION_IDS = {
  SELECT_HOME: 'channel_home_select_agent',
  SELECT_INLINE: 'channel_agent_select',
  RESET_INLINE: 'channel_agent_reset',
  OPEN_THREAD: 'channel_home_open_thread',
} as const;

export const WORKSPACE_HOME_ACTION_IDS = new Set<string>(Object.values(HOME_ACTION_IDS));

const MAX_INLINE_AGENT_BUTTONS = 8;
const MAX_SELECT_OPTIONS = 100;

const channelIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w-]+$/);

function plain(text: string, maxPoints = 3000): PlainTextElement {
  const points = [...text];
  const bounded =
    points.length <= maxPoints
      ? text
      : `${points
          .slice(0, Math.max(1, maxPoints - 1))
          .join('')
          .trimEnd()}…`;
  return { type: 'plain_text', text: bounded || ' ', emoji: false };
}

function safePublicUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return parsed.toString();
    if (
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    )
      return parsed.toString();
    return undefined;
  } catch {
    return undefined;
  }
}

function formatThreadTime(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function formatThreadState(state: string): string {
  switch (state) {
    case 'delivered':
      return 'Completed';
    case 'requires_action':
      return 'Waiting for input';
    case 'executing':
    case 'queued':
    case 'delivering':
      return 'Running';
    case 'cancelled':
      return 'Stopped';
    case 'failed':
      return 'Failed';
    default:
      return state;
  }
}

function selectOptions(agents: readonly SlackHomeAgent[]): PlainTextOption[] {
  return agents.slice(0, MAX_SELECT_OPTIONS).map((agent) => {
    const suffix = agent.isDefault ? ' (default)' : '';
    return {
      text: plain(`${agent.name}${suffix}`, 75),
      value: agent.channelId,
    };
  });
}

export function parseSelectedChannelId(raw?: string): string | null {
  if (!raw) return null;
  const direct = channelIdSchema.safeParse(raw);
  if (direct.success) return direct.data;
  try {
    const parsed = z.object({ channelId: channelIdSchema }).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.channelId : null;
  } catch {
    return null;
  }
}

export function noAgentMessage(appTitle: string): string {
  return `No agent is configured for this Slack conversation. Ask your ${appTitle} administrator to connect one under Settings, Integrations, Slack.`;
}

/**
 * Builds the Slack App Home view (`type: 'home'`) using plain_text for all untrusted names,
 * descriptions, and account labels so user-authored strings cannot inject Slack mrkdwn or mentions.
 */
export function buildAppHomeView(snapshot: SlackHomeSnapshot, appTitle = 'LibreChat'): SlackView {
  const blocks: SlackBlocks = [
    {
      type: 'header',
      text: plain(appTitle, 150),
    },
  ];

  if (!snapshot.linked) {
    blocks.push(
      {
        type: 'section',
        text: plain('Status: Not connected to your LibreChat account yet.'),
      },
      {
        type: 'section',
        text: plain(
          `Send a direct message to this app to link your ${appTitle} account and see your authorized agents and recent threads here.`,
        ),
      },
    );
    return { type: 'home', blocks };
  }

  const active = snapshot.agents.find((agent) => agent.selected);
  const statusLines = [
    snapshot.accountLabel
      ? `Status: Connected as ${snapshot.accountLabel}`
      : `Status: Connected to ${appTitle}`,
    active ? `Active DM and Assistant agent: ${active.name}` : 'Active agent: None configured',
  ];
  blocks.push({
    type: 'section',
    text: plain(statusLines.join('\n')),
  });

  blocks.push({ type: 'divider' });
  blocks.push({
    type: 'header',
    text: plain('Your Agents', 150),
  });

  if (!snapshot.agents.length) {
    blocks.push({
      type: 'section',
      text: plain(
        snapshot.missingAgent
          ? noAgentMessage(appTitle)
          : 'No authorized agents are currently connected to this Slack workspace.',
      ),
    });
  } else if (snapshot.agents.length <= MAX_INLINE_AGENT_BUTTONS) {
    for (const agent of snapshot.agents) {
      const tags: string[] = [];
      if (agent.selected) tags.push('Active');
      if (agent.isDefault) tags.push('Default');
      if (!agent.linked) tags.push('Links on first message');
      const headerLine = tags.length ? `${agent.name} (${tags.join(', ')})` : agent.name;
      const body = agent.description ? `${headerLine}\n${agent.description}` : headerLine;
      const canSwitch = !agent.selected;
      blocks.push({
        type: 'section',
        text: plain(body),
        ...(canSwitch
          ? {
              accessory: {
                type: 'button',
                action_id: HOME_ACTION_IDS.SELECT_HOME,
                text: plain('Select', 75),
                value: agent.channelId,
              },
            }
          : {}),
      });
    }
  } else {
    const options = selectOptions(snapshot.agents);
    const initial = active ? options.find((opt) => opt.value === active.channelId) : undefined;
    blocks.push({
      type: 'section',
      text: plain('Choose which agent handles new direct messages and Assistant threads:'),
      accessory: {
        type: 'static_select',
        action_id: HOME_ACTION_IDS.SELECT_HOME,
        placeholder: plain('Choose an agent', 150),
        options,
        ...(initial ? { initial_option: initial } : {}),
      },
    });
  }

  const hasDefault = snapshot.agents.some((agent) => agent.isDefault);
  if (active && !active.isDefault) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: HOME_ACTION_IDS.RESET_INLINE,
          text: plain(hasDefault ? 'Use workspace default' : 'Clear selection', 75),
          value: 'reset',
        },
      ],
    });
  }

  blocks.push({ type: 'divider' });
  blocks.push({
    type: 'header',
    text: plain('Recent Threads', 150),
  });

  if (!snapshot.recentThreads.length) {
    blocks.push({
      type: 'section',
      text: plain(
        'No recent Slack threads yet. Start a direct message or Assistant thread to begin.',
      ),
    });
  } else {
    for (const thread of snapshot.recentThreads.slice(0, 5)) {
      const when = formatThreadTime(thread.updatedAt);
      const line = `${thread.agentName} - ${formatThreadState(thread.state)}${when ? ` (${when})` : ''}`;
      const url = safePublicUrl(thread.url);
      blocks.push({
        type: 'section',
        text: plain(line),
        ...(url
          ? {
              accessory: {
                type: 'button',
                action_id: HOME_ACTION_IDS.OPEN_THREAD,
                text: plain(`Open in ${appTitle}`, 75),
                url,
              },
            }
          : {}),
      });
    }
  }

  return { type: 'home', blocks };
}

/** Builds an actor-private ephemeral message for `/agent` and inline DM/Assistant switching. */
export function buildAgentPickerResponse(
  result: SlackAgentSwitchResult,
  opts?: { appTitle?: string; singleAgentName?: string },
): { response_type: 'ephemeral'; text: string; blocks: SlackBlocks } {
  const appTitle = opts?.appTitle || 'LibreChat';
  if (!result.ok) {
    if (result.error === 'unlinked') {
      const text = `Link your ${appTitle} account before switching agents. Send a direct message to this app to receive a link card.`;
      return {
        response_type: 'ephemeral',
        text,
        blocks: [{ type: 'section', text: plain(text) }],
      };
    }
    if (result.error === 'single_agent') {
      const name = opts?.singleAgentName || 'this agent';
      const text = `This Slack app is bound directly to ${name}.`;
      return {
        response_type: 'ephemeral',
        text,
        blocks: [{ type: 'section', text: plain(text) }],
      };
    }
    const agents = result.agents ?? [];
    let heading: string;
    if (result.missingAgent) heading = noAgentMessage(appTitle);
    else if (result.error === 'ambiguous')
      heading = 'Multiple authorized agents matched. Choose one below:';
    else if (result.error === 'not_found')
      heading = 'No authorized agent matched that name. Choose an available agent below:';
    else
      heading =
        'That agent is no longer available to your account. Choose an available agent below:';
    const blocks: SlackBlocks = [{ type: 'section', text: plain(heading) }];
    if (agents.length) {
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'static_select',
            action_id: HOME_ACTION_IDS.SELECT_INLINE,
            placeholder: plain('Select an agent', 150),
            options: selectOptions(agents),
          },
        ],
      });
    }
    return { response_type: 'ephemeral', text: heading, blocks };
  }

  const selected = result.selected;
  const agents = result.agents;
  if (!agents.length) {
    const text = 'No authorized agents are currently connected to this Slack workspace.';
    return {
      response_type: 'ephemeral',
      text,
      blocks: [{ type: 'section', text: plain(text) }],
    };
  }

  let summary: string;
  if (result.cleared) {
    summary = selected
      ? `Reset to workspace default agent: ${selected.name} (applies to new DMs and Assistant threads).`
      : 'Cleared your custom agent preference.';
  } else if (selected) {
    const linkNote = selected.linked
      ? ''
      : ' Your first message to this agent will ask you to confirm your account link.';
    summary = `Active agent for new DMs and Assistant threads: ${selected.name}.${linkNote}`;
  } else {
    summary = 'Choose an agent for new DMs and Assistant threads:';
  }

  const blocks: SlackBlocks = [{ type: 'section', text: plain(summary) }];
  const hasDefault = agents.some((agent) => agent.isDefault);
  const showSelector = agents.length > 1 || !selected;
  const showReset = Boolean(selected && !selected.isDefault);
  if (showSelector || showReset) {
    const options = selectOptions(agents);
    const initial = selected ? options.find((opt) => opt.value === selected.channelId) : undefined;
    blocks.push({
      type: 'actions',
      elements: [
        ...(showSelector
          ? [
              {
                type: 'static_select' as const,
                action_id: HOME_ACTION_IDS.SELECT_INLINE,
                placeholder: plain('Switch agent', 150),
                options,
                ...(initial ? { initial_option: initial } : {}),
              },
            ]
          : []),
        ...(showReset
          ? [
              {
                type: 'button' as const,
                action_id: HOME_ACTION_IDS.RESET_INLINE,
                text: plain(hasDefault ? 'Use default' : 'Clear selection', 75),
                value: 'reset',
              },
            ]
          : []),
      ],
    });
  }
  return { response_type: 'ephemeral', text: summary, blocks };
}
