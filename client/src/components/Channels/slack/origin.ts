import type { TConversationChannel } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';

/** "Slack · #channel" for a channel conversation, "Slack" for a DM or an unread channel. */
export function slackOriginLabel(
  localize: ReturnType<typeof useLocalize>,
  channel: TConversationChannel,
): string {
  return channel.name
    ? localize('com_ui_slack_origin_named', { 0: channel.name })
    : localize('com_ui_slack');
}

/** Opens the channel in the Slack app when installed, else in the browser. */
export function slackOriginUrl(channel: TConversationChannel): string {
  const url = new URL('https://slack.com/app_redirect');
  url.searchParams.set('team', channel.teamId);
  url.searchParams.set('channel', channel.channelId);
  return url.toString();
}
