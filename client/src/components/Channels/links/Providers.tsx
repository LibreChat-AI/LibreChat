import { useId, useRef, useState } from 'react';
import { Button, Chip, ErrorCard } from '@librechat/client';
import type { ChannelProviderSummary, ChannelLinkProvider } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { useLinksSummary } from './queries';
import type { TranslationKeys } from '~/hooks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import SettingsRow from '~/components/Nav/Settings/Row';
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
    <li className="py-2">
      <SettingsRow
        heading="h3"
        icon={<ProviderIcon provider={summary.provider} />}
        label={name}
        description={localize(text.count, { count: summary.activeCount })}
      >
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
      </SettingsRow>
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
  const failure = useQueryFailure(summary, principalKey);

  const providers = order.flatMap(
    (provider) => summary.data?.providers.find((row) => row.provider === provider) ?? [],
  );
  if (summary.data && providers.length === 0) return null;
  return (
    <section
      className="space-y-2"
      aria-labelledby={`${id}-title`}
      data-testid="channel-provider-links"
    >
      <h2 id={`${id}-title`} className="sr-only">
        {localize('com_ui_channel_link_personal')}
      </h2>
      {summary.isLoading && !failure && <Loading label="com_ui_channel_link_loading" />}
      {failure && (
        <ErrorCard
          message={localize('com_ui_channel_links_read_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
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
