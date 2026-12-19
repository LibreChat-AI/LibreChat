import { isSlackPermalink } from 'librechat-data-provider';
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

/** Opens the thread through its permalink, else the channel, in the Slack app when installed. */
export function slackOriginUrl(channel: TConversationChannel): string {
  if (isSlackPermalink(channel.url)) return channel.url;
  const url = new URL('https://slack.com/app_redirect');
  url.searchParams.set('team', channel.teamId);
  url.searchParams.set('channel', channel.channelId);
  return url.toString();
}
