import { Button, Chip } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import AppName, { useAppLabel } from './AppName';
import { useLocalize } from '~/hooks';

/**
 * One connected workspace in the list. One that no agent answers yet says so, and where its setup
 * can be continued the button goes there and the name opens the workspace.
 */
export default function Row({
  workspace,
  app,
  notice,
  manageable,
  disabled,
  onManage,
  onResume,
}: {
  workspace: SlackWorkspace;
  /** The Slack app, where two apps joined one team. */
  app?: { name?: string; appId: string };
  notice?: TranslationKeys;
  manageable: boolean;
  disabled: boolean;
  onManage: () => void;
  /** Present while choosing an agent is what is left of the setup. */
  onResume?: () => void;
}) {
  const localize = useLocalize();
  const label = useAppLabel();
  const unanswered = !notice && manageable && workspace.unrouted === true;
  const resume = unanswered ? onResume : undefined;
  const named = app
    ? localize('com_ui_channel_links_in', { 0: label(app.name, app.appId), 1: workspace.teamName })
    : workspace.teamName;
  return (
    <li aria-label={workspace.teamName} className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        {/* The notice sits beside the name, and under it where there is no room. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {resume ? (
            <Button
              type="button"
              variant="inline-link"
              className="max-w-full justify-start"
              disabled={disabled}
              aria-label={localize('com_ui_slack_manage_named', { 0: named })}
              onClick={onManage}
            >
              <span className="text-text-primary truncate text-sm font-medium hover:underline">
                {workspace.teamName}
              </span>
            </Button>
          ) : (
            <p className="text-text-primary max-w-full truncate text-sm font-medium">
              {workspace.teamName}
            </p>
          )}
          {notice && <Chip tone="warning">{localize(notice)}</Chip>}
          {unanswered && <Chip tone="warning">{localize('com_ui_slack_agent_chip')}</Chip>}
        </div>
        {app && (
          <p className="text-text-secondary truncate text-xs">
            <AppName name={app.name} appId={app.appId} />
          </p>
        )}
      </div>
      {manageable && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          disabled={disabled}
          aria-label={localize(
            resume ? 'com_ui_slack_setup_continue_named' : 'com_ui_slack_manage_named',
            { 0: named },
          )}
          onClick={resume ?? onManage}
        >
          {localize(resume ? 'com_ui_slack_setup_continue' : 'com_ui_manage')}
        </Button>
      )}
    </li>
  );
}
