import { memo } from 'react';
import { SlackIcon } from '@librechat/client';
import type { TConversationChannel } from 'librechat-data-provider';
import { slackOriginLabel } from '~/components/Channels/slack/origin';
import { useLocalize } from '~/hooks';

/** The Slack mark on a chat a Slack thread started: an icon, with "Slack · #channel" spoken, or
 *  shown when `caption` is set. */
function SlackMark({
  channel,
  labelId,
  caption = false,
}: {
  channel: TConversationChannel;
  labelId: string;
  caption?: boolean;
}) {
  const localize = useLocalize();
  const label = slackOriginLabel(localize, channel);
  return (
    <span className="text-text-secondary flex shrink-0 items-center gap-1.5 text-xs font-normal">
      <span aria-hidden="true" className="flex">
        <SlackIcon className="icon-sm" />
      </span>
      <span id={labelId} className={caption ? 'whitespace-nowrap' : 'sr-only'}>
        {label}
      </span>
    </span>
  );
}

export default memo(SlackMark);
