import { useTranslation } from 'react-i18next';
import { InfoHoverCard } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useSlackWorkspaceDetail } from '../useSlackWorkspaces';
import { cn, formatTimeAgo } from '~/utils';
import { useLocalize } from '~/hooks';
import AppName from './AppName';

const DOTS = { success: 'bg-status-success', warning: 'bg-status-warning' };

function State({
  label,
  tone,
  children,
}: {
  label: string;
  tone?: keyof typeof DOTS;
  children: ReactNode;
}) {
  return (
    <li className="flex min-h-8 items-center gap-3">
      <span className="text-text-primary shrink-0 text-sm">{label}</span>
      <span className="text-text-secondary ms-auto flex min-w-0 items-center gap-2 text-end text-sm">
        {tone && (
          <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', DOTS[tone])} />
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
      </span>
    </li>
  );
}

/** A stopped gateway says so whatever its age. */
function gatewayLabel(seen: boolean, outdated: boolean) {
  if (!seen) return 'com_ui_slack_status_offline';
  return outdated ? 'com_ui_slack_status_outdated' : 'com_ui_slack_status_online';
}

/** Behind the workspace's name: which app it is, and where it stands with Slack. */
export default function Info({
  workspace,
  principalKey,
  configured,
  reached,
  boundary,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  configured: boolean;
  /** Whether Slack has reached the bot; unknown to someone who cannot read the app. */
  reached?: boolean;
  /** The dialog the card stays inside. */
  boundary: Element | null;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const detail = useSlackWorkspaceDetail(principalKey, workspace.workspaceId);
  const current = detail.data?.workspace ?? workspace;
  const disconnected = workspace.status === 'disconnected';
  const active = configured && !disconnected;
  const gateway = detail.data?.gatewaySeen;
  const outdated = detail.data?.gatewayOutdated === true;
  const answered = current.lastAnswerAt ? new Date(current.lastAnswerAt) : undefined;
  const missing = Boolean(current.missingScopes?.length);
  const label = localize('com_ui_slack_status_info');

  return (
    <InfoHoverCard
      icon="info"
      label={label}
      contentClassName="w-72 max-sm:w-(--radix-hover-card-content-available-width)"
      collisionBoundary={boundary}
      collisionPadding={16}
      content={
        <ul aria-label={label} className="flex flex-col gap-1">
          <State label={localize('com_ui_slack_step_app')}>
            <AppName name={workspace.appName} appId={workspace.appId} />
          </State>
          {disconnected && (
            <State label={localize('com_ui_slack_status')} tone="warning">
              {localize('com_ui_slack_status_disconnected')}
            </State>
          )}
          {active && reached != null && (
            <State
              label={localize('com_ui_slack_status_reaches')}
              tone={reached ? 'success' : 'warning'}
            >
              {localize(reached ? 'com_ui_yes' : 'com_ui_slack_status_not_yet')}
            </State>
          )}
          {active && gateway != null && (
            <State
              label={localize('com_ui_slack_status_gateway')}
              tone={gateway && !outdated ? 'success' : 'warning'}
            >
              {localize(gatewayLabel(gateway, outdated))}
            </State>
          )}
          {active && (
            <State
              label={localize('com_ui_slack_status_scopes')}
              tone={missing ? 'warning' : 'success'}
            >
              {localize(missing ? 'com_ui_slack_status_missing' : 'com_ui_slack_status_complete')}
            </State>
          )}
          {active && answered && (
            <State label={localize('com_ui_slack_status_last_answer')}>
              {Date.now() - answered.getTime() < 60_000
                ? localize('com_ui_slack_status_just_now')
                : formatTimeAgo(answered, Date.now(), i18n.language)}
            </State>
          )}
        </ul>
      }
    />
  );
}
