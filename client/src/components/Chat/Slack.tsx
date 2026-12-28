import { ExternalLink } from 'lucide-react';
import { Button, Chip, TooltipAnchor } from '@librechat/client';
import type { TConversationChannel } from 'librechat-data-provider';
import { slackOriginLabel, slackOriginUrl } from '~/components/Channels/slack/origin';
import { useLocalize } from '~/hooks';

/** Where a Slack thread's conversation came from, beside the model in the header. */
export function SlackChip({ channel }: { channel: TConversationChannel }) {
  const localize = useLocalize();
  return <Chip size="sm">{slackOriginLabel(localize, channel)}</Chip>;
}

/** Opens the conversation's Slack channel; icon only on a small screen. */
export function OpenInSlack({
  channel,
  compact,
}: {
  channel: TConversationChannel;
  compact: boolean;
}) {
  const localize = useLocalize();
  const label = localize('com_ui_open_in_slack');
  const link = (
    <a
      href={slackOriginUrl(channel)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={compact ? label : undefined}
    >
      <ExternalLink className="size-4" aria-hidden="true" />
      {!compact && label}
    </a>
  );
  if (!compact) {
    return (
      <Button asChild variant="outline" size="dense">
        {link}
      </Button>
    );
  }
  return (
    <TooltipAnchor
      description={label}
      render={
        <Button asChild variant="outline" size="icon">
          {link}
        </Button>
      }
    />
  );
}
