import { useId, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Alert, Button, Spinner } from '@librechat/client';
import type { SlackAppRegistration } from 'librechat-data-provider';
import { ManifestView, Toggle } from '~/components/SidePanel/Agents/ChannelSetup';
import { useSlackApps, useSlackWorkspaces } from '../../useSlackWorkspaces';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { Collapse, ErrorCard } from '~/components/ui';
import { Body, Footer } from '../../Frame';
import { Url } from '../App';

/**
 * Step 2: Slack calls the events address and LibreChat notes that it did. Nothing is pushed to the
 * page, so this view asks again while it is open. It shows what to do in Slack and that it waits;
 * the rest is for when that does not work. It opens by itself when a read fails, never on a timer,
 * and only the person closes it.
 */
export default function Verify({
  app,
  principalKey,
  paste,
  eventsBaseUrl,
  installed,
  arrived,
  busy,
  heading,
  onValues,
  onSkip,
  onDone,
}: {
  app: SlackAppRegistration;
  principalKey: string;
  /** The first manifest could not name the events address, so a second one is pasted here. */
  paste: boolean;
  /** Where Slack's events go, for an address too local to be written into a manifest. */
  eventsBaseUrl?: string;
  /** A workspace uses the app already, so a message to the bot can end the wait too. */
  installed: boolean;
  /** Slack's check is in; only shown when the step was opened on its own to wait for it. */
  arrived: boolean;
  busy: boolean;
  heading: (text: string) => React.ReactNode;
  onValues: () => void;
  onSkip?: () => void;
  onDone: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const { user } = useAuthContext();
  const [copied, setCopied] = useState(false);
  /** Unset until a read fails or the person opens or closes the line. */
  const [chosen, setChosen] = useState<boolean | null>(null);
  const manifest = app.manifest ? JSON.stringify(app.manifest, null, 2) : '';
  const copy = useCopyToClipboard({ text: manifest });
  const apps = useSlackApps(principalKey, { watch: !arrived });
  const workspaces = useSlackWorkspaces(principalKey, true, installed && !arrived);
  const suffix = `/${encodeURIComponent(user?.tenantId || '_')}/${encodeURIComponent(app.appId)}`;
  const written = app.manifest?.settings.event_subscriptions?.request_url;
  const address = written ?? (eventsBaseUrl ? eventsBaseUrl + suffix : undefined);
  const slack = `https://api.slack.com/apps/${encodeURIComponent(app.appId)}`;
  const second = paste && manifest !== '';
  /** No manifest can name this address, so it has to be typed into Slack by hand. */
  const typed = written == null && address != null;
  if (chosen === null && (apps.isError || workspaces.isError)) setChosen(true);
  const open = chosen === true;

  if (arrived) {
    return (
      <>
        <Body>
          <div className="flex flex-col gap-4">
            {heading(localize('com_ui_slack_check_title'))}
            <Alert variant="success" role="status">
              {localize('com_ui_slack_check_arrived')}
            </Alert>
          </div>
        </Body>
        <Footer>
          <div className="flex justify-end">
            <Button type="button" onClick={onDone}>
              {localize('com_ui_done')}
            </Button>
          </div>
        </Footer>
      </>
    );
  }

  let how = (
    /* Slack shows Retry or Verified, and nothing here can tell which. */
    <div className="text-text-secondary flex flex-col gap-2 text-sm">
      <p>{localize('com_ui_slack_check_how')}</p>
      <p>
        {localize('com_ui_slack_check_verified')}
        {installed && ` ${localize('com_ui_slack_check_message')}`}
      </p>
    </div>
  );
  if (second) {
    how = <p className="text-text-secondary text-sm">{localize('com_ui_slack_check_paste')}</p>;
  } else if (typed) {
    how = <p className="text-text-secondary text-sm">{localize('com_ui_slack_check_address')}</p>;
  }
  const url = address && <Url label={localize('com_ui_slack_apps_events')} value={address} />;

  return (
    <Body>
      <div className="flex flex-col gap-4">
        {heading(localize('com_ui_slack_check_title'))}
        {how}
        {second && (
          <ManifestView
            id={`${id}-manifest`}
            text={manifest}
            copied={copied}
            onCopy={() => copy(setCopied)}
            defaultOpen={false}
          />
        )}
        {typed && url}
        {apps.isError && (
          <ErrorCard
            message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_load_error'))}
            action={{ label: localize('com_ui_retry'), onClick: () => void apps.refetch() }}
          />
        )}
        {workspaces.isError && !apps.isError && (
          <ErrorCard
            message={localize('com_ui_slack_workspaces_load_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void workspaces.refetch() }}
          />
        )}
        <div className="flex items-center justify-between gap-2">
          <p
            role="status"
            className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap sm:gap-2 sm:text-sm"
          >
            <Spinner className="size-3.5 shrink-0 sm:size-4" aria-hidden="true" />
            {localize('com_ui_slack_check_waiting')}
          </p>
          <Button asChild className="ms-auto shrink-0 whitespace-nowrap">
            <a
              href={`${slack}/${second ? 'app-manifest' : 'event-subscriptions'}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="sm:hidden">
                {localize(
                  second ? 'com_ui_slack_open_manifest_short' : 'com_ui_slack_open_events_short',
                )}
              </span>
              <span className="hidden sm:inline">
                {localize(second ? 'com_ui_slack_open_manifest' : 'com_ui_slack_open_events')}
              </span>
              <ExternalLink className="size-4" aria-hidden="true" />
            </a>
          </Button>
        </div>
        <div className="flex flex-col items-start text-sm">
          <Toggle open={open} controls={`${id}-still`} onToggle={() => setChosen(!open)}>
            {localize('com_ui_slack_check_still')}
          </Toggle>
          <div id={`${id}-still`} className="w-full">
            <Collapse open={open}>
              <div className="text-text-primary flex flex-col items-start gap-4 pt-3">
                <p className="text-text-secondary text-sm">
                  {localize('com_ui_slack_check_secret')}
                </p>
                {!typed && <div className="w-full">{url}</div>}
                <div className="flex w-full flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="dense"
                    /* The padding sits outside the label, which lines up with the column. */
                    className="-ms-3"
                    disabled={busy}
                    onClick={onValues}
                  >
                    {localize('com_ui_slack_check_values')}
                  </Button>
                  {onSkip && (
                    <Button
                      type="button"
                      variant="outline"
                      className="ms-auto"
                      disabled={busy}
                      onClick={onSkip}
                    >
                      {localize('com_ui_slack_check_skip')}
                    </Button>
                  )}
                </div>
              </div>
            </Collapse>
          </div>
        </div>
      </div>
    </Body>
  );
}
