import { memo } from 'react';
import { SlackIcon } from '@librechat/client';
import type { TConversationChannel } from 'librechat-data-provider';
import { slackOriginLabel } from '~/components/Channels/slack/origin';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The Slack mark on a chat a Slack thread started: an icon, with "Slack #channel" spoken, or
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
    <span
      className={cn(
        'text-text-secondary flex items-center gap-1.5 text-xs font-normal',
        /* A caption has the room the title leaves, down to the icon alone; the full label stays
           spoken. */
        caption ? 'min-w-4 flex-1 overflow-hidden' : 'shrink-0',
      )}
    >
      <span aria-hidden="true" className="flex shrink-0">
        <SlackIcon className="icon-sm" />
      </span>
      <span id={labelId} className={caption ? 'truncate' : 'sr-only'}>
        {label}
      </span>
    </span>
  );
}

export default memo(SlackMark);
