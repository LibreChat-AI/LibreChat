import { useId, useRef, useState } from 'react';
import { Button, Chip } from '@librechat/client';
import type { ChannelProviderSummary, ChannelLinkProvider } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { useLinksSummary } from './queries';
import type { TranslationKeys } from '~/hooks';
import { ErrorCard } from '~/components/ui';
import ProviderIcon from './ProviderIcon';
import { useLocalize } from '~/hooks';
import Loading from '../Loading';
import Status from './Status';
import Manage from './Manage';

const order: ChannelLinkProvider[] = ['slack', 'discord'];

const copy: Record<
  ChannelLinkProvider,
  { name: TranslationKeys; count: TranslationKeys; attention: TranslationKeys }
> = {
  slack: {
    name: 'com_ui_slack_workspaces_title',
    count: 'com_ui_channel_links_slack_count',
    attention: 'com_ui_channel_links_slack_attention',
  },
  discord: {
    name: 'com_ui_discord_name',
    count: 'com_ui_channel_links_discord_count',
    attention: 'com_ui_channel_links_discord_attention',
  },
};

function Provider({
  summary,
  children,
  principalKey,
}: {
  summary: ChannelProviderSummary;
  children?: ReactNode;
  principalKey: string;
}) {
  const localize = useLocalize();
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const text = copy[summary.provider];
  const name = localize(text.name);
  return (
    <li className="flex flex-wrap items-center gap-3 py-2">
      <ProviderIcon provider={summary.provider} />
      <div className="min-w-0 flex-1">
        <h3 className="text-text-primary text-sm font-medium">{name}</h3>
        <p className="text-text-secondary mt-0.5 text-xs">
          {localize(text.count, { count: summary.activeCount })}
        </p>
      </div>
      {summary.attentionCount > 0 ? (
        <Chip tone="warning">{localize(text.attention, { count: summary.attentionCount })}</Chip>
      ) : (
        <Status kind={summary.status} />
      )}
      <Button
        ref={manageRef}
        variant="outline"
        aria-label={localize('com_ui_channel_links_manage', { 0: name })}
        onClick={() => setOpen(true)}
      >
        {localize('com_ui_manage')}
      </Button>
      <Manage
        principalKey={principalKey}
        summary={summary}
        open={open}
        onOpenChange={setOpen}
        triggerRef={manageRef}
      >
        {children}
      </Manage>
    </li>
  );
}

/** One summary row per provider with links; the section is hidden when there are none. */
export default function Providers({
  principalKey,
  summary,
  slack,
  discord,
}: {
  principalKey: string;
  summary: ReturnType<typeof useLinksSummary>;
  slack?: ReactNode;
  discord?: ReactNode;
}) {
  const localize = useLocalize();
  const id = useId();

  const providers = order.flatMap(
    (provider) => summary.data?.providers.find((row) => row.provider === provider) ?? [],
  );
  if (summary.isSuccess && providers.length === 0) return null;
  return (
    <section
      className="space-y-2"
      aria-labelledby={`${id}-title`}
      data-testid="channel-provider-links"
    >
      <h2 id={`${id}-title`} className="sr-only">
        {localize('com_ui_channel_link_personal')}
      </h2>
      {summary.isLoading && <Loading label="com_ui_channel_link_loading" />}
      {summary.isError && (
        <ErrorCard
          message={localize('com_ui_channel_links_read_error')}
          action={{ label: localize('com_ui_retry'), onClick: () => void summary.refetch() }}
        />
      )}
      {providers.length > 0 && (
        <ul className="flex flex-col">
          {providers.map((row) => (
            <Provider key={row.provider} summary={row} principalKey={principalKey}>
              {row.provider === 'slack' ? slack : discord}
            </Provider>
          ))}
        </ul>
      )}
    </section>
  );
}
