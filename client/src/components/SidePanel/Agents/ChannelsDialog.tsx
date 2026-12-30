import { useId, useMemo } from 'react';
import { Search } from 'lucide-react';
import {
  Button,
  DiscordIcon,
  FilterInput,
  OGDialog,
  OGDialogTitle,
  OGDialogContent,
  OGDialogDescription,
  SlackIcon,
} from '@librechat/client';
import type { ComponentType, ReactElement } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import useLibrarySearch from './Tools/useLibrarySearch';
import { CompactEmpty } from './Tools/List';
import { useLocalize } from '~/hooks';
import Close from './Page/Close';

export type ChannelKind = 'slack' | 'discord';

interface ChannelOption {
  kind: ChannelKind;
  icon: ComponentType<{ className?: string }>;
  name: TranslationKeys;
  description: TranslationKeys;
}

/** The Slack mark, sized by the icon box like Discord. */
const SlackLogo = ({ className }: { className?: string }): ReactElement => (
  <span className={`${className ?? ''} flex [&_svg]:size-full`}>
    <SlackIcon />
  </span>
);

/** The Discord mark, sized by the icon box like the Slack one. */
const DiscordLogo = ({ className }: { className?: string }): ReactElement => (
  <span className={`${className ?? ''} flex [&_svg]:size-full`}>
    <DiscordIcon />
  </span>
);

/** Messaging apps an agent can be connected to; Slack is the first. */
const CHANNELS: ChannelOption[] = [
  {
    kind: 'discord',
    name: 'com_ui_discord_name',
    description: 'com_ui_discord_channel_description',
    icon: DiscordLogo,
  },
  {
    kind: 'slack',
    icon: SlackLogo,
    name: 'com_ui_channels_slack',
    description: 'com_ui_channels_slack_description',
  },
];

interface ChannelsDialogProps {
  discord?: boolean;
  slack?: boolean;
  open: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  onOpenChange: (open: boolean) => void;
  onSelect: (kind: ChannelKind) => void;
}

/** The channel library: the same shell as the tool library, listing where an agent can be reached. */
export default function ChannelsDialog({
  open,
  triggerRef,
  onOpenChange,
  onSelect,
  discord = false,
  slack = true,
}: ChannelsDialogProps) {
  const workspace = useWorkspace();
  const localize = useLocalize();
  const id = useId();
  const { search, setSearch, searchRef, onEscapeKeyDown } = useLibrarySearch();
  const query = search.trim().toLowerCase();
  const options = useMemo(
    () =>
      CHANNELS.filter(
        (channel) =>
          (channel.kind === 'discord' ? discord : slack) &&
          (query === '' ||
            localize(channel.name).toLowerCase().includes(query) ||
            localize(channel.description).toLowerCase().includes(query)),
      ),
    [query, localize, discord, slack],
  );

  return (
    <OGDialog triggerRef={triggerRef} open={open} onOpenChange={onOpenChange}>
      <OGDialogContent
        showCloseButton={!workspace}
        onEscapeKeyDown={onEscapeKeyDown}
        className="w-11/12 max-w-[40rem] overflow-hidden md:max-h-[92vh]"
      >
        <OGDialogDescription className="sr-only">
          {localize('com_ui_channels_catalog_description')}
        </OGDialogDescription>
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-col gap-4">
            {/* Only the title shares a row with the dialog's close button, so only it keeps clear of it. */}
            <div className={workspace ? 'flex items-center justify-between gap-2' : 'pe-10'}>
              <OGDialogTitle>{localize('com_ui_channels_title')}</OGDialogTitle>
              {workspace && <Close />}
            </div>
            <FilterInput
              ref={searchRef}
              type="text"
              surface="dialog"
              inputId={`${id}-search`}
              label={localize('com_ui_channels_catalog_search')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div className="min-h-0 overflow-y-auto">
            {options.length === 0 ? (
              <div role="status">
                <CompactEmpty
                  icon={Search}
                  title={localize(
                    workspace ? 'com_ui_no_results_found' : 'com_ui_channels_catalog_empty',
                  )}
                />
              </div>
            ) : (
              <ul
                className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                aria-label={localize('com_ui_channels_catalog_title')}
              >
                {options.map((channel) => {
                  const Icon = channel.icon;
                  return (
                    <li key={channel.kind}>
                      <div className="border-border-control hover:bg-surface-tertiary h-full rounded-2xl border">
                        <Button
                          type="button"
                          variant="card"
                          size="tile"
                          aria-describedby={`${id}-${channel.kind}`}
                          className="h-full w-full flex-col items-stretch"
                          onClick={() => onSelect(channel.kind)}
                        >
                          <span className="flex items-start gap-3">
                            <span
                              className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-xl border"
                              aria-hidden="true"
                            >
                              <Icon className="size-5" />
                            </span>
                            <span className="flex min-w-0 flex-col">
                              <span className="text-text-primary text-sm font-semibold">
                                {localize(channel.name)}
                              </span>
                              <span className="text-text-secondary text-2xs tracking-wide uppercase">
                                {localize('com_ui_channels_kind_messaging')}
                              </span>
                            </span>
                          </span>
                          <span
                            id={`${id}-${channel.kind}`}
                            className="text-text-secondary mt-2 text-xs"
                          >
                            {localize(channel.description)}
                          </span>
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
