import { Plus } from 'lucide-react';
import { labelVariants } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useSlackApps } from '../useSlackWorkspaces';
import { ErrorCard } from '~/components/ui';
import { checked } from './setup/steps';
import { useLocalize } from '~/hooks';
import AddButton from '../AddButton';
import Loading from '../Loading';
import Line from './setup/Line';

/**
 * Add workspace: go on with a saved Slack app, one already in a workspace included, or set up a
 * new one.
 */
export default function Add({
  principalKey,
  workspaces,
  busy,
  onSetup,
  onEditApp,
}: {
  principalKey: string;
  workspaces: SlackWorkspace[];
  busy: boolean;
  /** Opens the setup, for a saved app or a new one. */
  onSetup: (appId?: string) => void;
  onEditApp: (appId: string) => void;
}) {
  const localize = useLocalize();
  const apps = useSlackApps(principalKey);
  const saved = apps.data?.pages.flatMap((page) => page.apps) ?? [];

  return (
    <div className="flex flex-col gap-6">
      {apps.isInitialLoading && <Loading />}
      {apps.isError && (
        <ErrorCard
          message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_load_error'))}
          action={{ label: localize('com_ui_retry'), onClick: () => void apps.refetch() }}
        />
      )}
      {apps.data && (
        <section className="flex flex-col gap-1">
          <h3 className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_slack_apps_title')}
          </h3>
          <ul className="flex flex-col">
            {saved.map((app) => (
              <Line
                key={app.appId}
                app={app}
                connected={workspaces.some((workspace) => workspace.appId === app.appId)}
                arrived={checked(app, workspaces)}
                disabled={busy}
                onSetup={() => onSetup(app.appId)}
                onEdit={() => onEditApp(app.appId)}
              />
            ))}
          </ul>
          <AddButton disabled={busy} onClick={() => onSetup()}>
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_slack_apps_add')}
          </AddButton>
        </section>
      )}
    </div>
  );
}
