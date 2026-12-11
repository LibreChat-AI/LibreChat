import {
  Button,
  DiscordIcon,
  InfoHoverCard,
  OGDialog,
  OGDialogTitle,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

export type ChannelKind = 'slack' | 'discord';

interface ChannelOption {
  kind: ChannelKind;
  name: TranslationKeys;
  description: TranslationKeys;
}

const CHANNELS: ChannelOption[] = [
  {
    kind: 'discord',
    name: 'com_ui_discord_name',
    description: 'com_ui_discord_channel_description',
  },
  {
    kind: 'slack',
    name: 'com_ui_channels_slack',
    description: 'com_ui_channels_slack_description',
  },
];

interface ChannelsDialogProps {
  discord?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (kind: ChannelKind) => void;
}

/** The channel library: the same shell as the tool library, listing where an agent can be reached. */
export default function ChannelsDialog({
  open,
  onOpenChange,
  onSelect,
  discord = false,
}: ChannelsDialogProps) {
  const localize = useLocalize();
  const options = CHANNELS.filter((channel) => channel.kind !== 'discord' || discord);

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogContent className="w-11/12 max-w-[40rem] overflow-hidden p-0 md:max-h-[92vh]">
        <OGDialogDescription className="sr-only">
          {localize('com_ui_channels_catalog_description')}
        </OGDialogDescription>
        <div className="space-y-4 p-6">
          <OGDialogTitle>{localize('com_ui_channels_title')}</OGDialogTitle>
          <ul aria-label={localize('com_ui_channels_catalog_title')} className="space-y-1">
            {options.map((channel) => (
              <li key={channel.kind} className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  className="flex-1 justify-start"
                  onClick={() => onSelect(channel.kind)}
                >
                  <span
                    className="flex size-5 items-center justify-center [&_svg]:size-5"
                    aria-hidden="true"
                  >
                    {channel.kind === 'discord' ? (
                      <DiscordIcon />
                    ) : (
                      <img src="assets/slack.svg" alt="" className="size-5" />
                    )}
                  </span>
                  {localize(channel.name)}
                </Button>
                <InfoHoverCard
                  icon="info"
                  label={localize('com_ui_discord_channel_info', { 0: localize(channel.name) })}
                  text={localize(channel.description)}
                />
              </li>
            ))}
          </ul>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
