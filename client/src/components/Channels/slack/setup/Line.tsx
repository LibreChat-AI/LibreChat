import { Button, Chip } from '@librechat/client';
import type { SlackAppRegistration } from 'librechat-data-provider';
import AppName, { useAppLabel } from '../AppName';
import { useLocalize } from '~/hooks';

/** One saved Slack app: where its setup stands and the one way on. */
export default function Line({
  app,
  connected,
  arrived,
  disabled,
  onSetup,
  onEdit,
}: {
  app: SlackAppRegistration;
  /** A workspace already uses the app, so it is edited from that workspace. */
  connected: boolean;
  /** Slack's check is in. */
  arrived: boolean;
  disabled: boolean;
  onSetup: () => void;
  onEdit: () => void;
}) {
  const localize = useLocalize();
  const name = useAppLabel()(app.name, app.appId);
  const shown = <AppName name={app.name} appId={app.appId} />;
  return (
    <li aria-label={name} className="flex items-center gap-3 py-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        {connected ? (
          <p className="text-text-primary max-w-full truncate text-sm font-medium">{shown}</p>
        ) : (
          <Button
            type="button"
            variant="inline-link"
            className="max-w-full justify-start"
            disabled={disabled}
            aria-label={localize('com_ui_slack_edit_app_named', { 0: name })}
            onClick={onEdit}
          >
            <span className="text-text-primary truncate text-sm font-medium hover:underline">
              {shown}
            </span>
          </Button>
        )}
        {!connected && (
          <Chip tone="warning">
            {localize(arrived ? 'com_ui_slack_setup_unfinished' : 'com_ui_slack_check_chip')}
          </Chip>
        )}
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        disabled={disabled}
        aria-label={localize(
          connected ? 'com_ui_slack_connect_named' : 'com_ui_slack_setup_continue_named',
          { 0: name },
        )}
        onClick={onSetup}
      >
        {localize(connected ? 'com_ui_slack_workspaces_connect' : 'com_ui_slack_setup_continue')}
      </Button>
    </li>
  );
}
