import { useEffect, useRef } from 'react';
import { ExternalLink } from 'lucide-react';
import { Alert, Button, Spinner, Stepper } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { SetupView, Outcome } from './steps';
import { STEPS, checked, connectionKey, currentStep, target } from './steps';
import { useSlackApps, useSlackWorkspaces } from '../../useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import { ErrorCard } from '~/components/ui';
import { Body, Head } from '../../Frame';
import { useLocalize } from '~/hooks';
import Loading from '../../Loading';
import Create from './Create';
import Verify from './Verify';
import Agent from './Agent';
import '~/components/Nav/SettingsTabs/Account/security.css';

const LABELS = {
  app: 'com_ui_slack_step_app',
  verify: 'com_ui_slack_step_verify',
  workspace: 'com_ui_slack_step_workspace',
  agent: 'com_ui_slack_step_agent',
} as const;

/**
 * The Slack setup in four steps. The step follows from what the server has saved, so closing the
 * dialog, reloading or another device resumes where it was left. Manage renders it only while its
 * app and workspace can still be worked on.
 */
export default function Setup({
  view,
  principalKey,
  workspaces,
  complete,
  busy,
  outcome,
  headingRef,
  onView,
  onInstall,
  onValues,
  onWorkspace,
  onCancel,
  onLeave,
}: {
  view: SetupView;
  principalKey: string;
  workspaces: SlackWorkspace[];
  /** Every page of workspaces is read, so what none of them shows is not there. */
  complete: boolean;
  busy: boolean;
  outcome: Outcome | null;
  /** The step's heading, which also takes focus when Slack's window is done. */
  headingRef: MutableRefObject<HTMLHeadingElement | null>;
  onView: (view: SetupView) => void;
  onInstall: (appId: string) => void;
  /** Opens Edit app, which comes back here. */
  onValues: (appId: string) => void;
  onWorkspace: (workspaceId: string) => void;
  onCancel: () => void;
  /** Closes the dialog for a link that leaves it. */
  onLeave: () => void;
}) {
  const localize = useLocalize();
  const apps = useSlackApps(principalKey);
  const read = useSlackWorkspaces(principalKey);
  const pages = apps.data?.pages;
  const app = pages?.flatMap((page) => page.apps).find((entry) => entry.appId === view.appId);
  const setup = pages?.[0]?.setup;
  const step = currentStep(view, app, workspaces);
  const workspace = target(view, workspaces);
  const phase = `${step}${step === 'app' && view.values ? '-values' : ''}`;
  const shown = useRef(phase);
  /* The dialog takes focus when the setup opens; each later step takes it to its heading. */
  useEffect(() => {
    if (shown.current === phase) return;
    shown.current = phase;
    headingRef.current?.focus();
  }, [phase, headingRef]);

  if (!pages || (view.appId != null && !app)) {
    return (
      <Body>
        {apps.isError ? (
          <ErrorCard
            message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_load_error'))}
            action={{ label: localize('com_ui_retry'), onClick: () => void apps.refetch() }}
          />
        ) : (
          <Loading />
        )}
      </Body>
    );
  }

  const heading = (text: string) => (
    <h3
      ref={headingRef}
      tabIndex={-1}
      className="text-text-primary text-base font-semibold focus:outline-none"
    >
      {text}
    </h3>
  );
  const arrived = app != null && checked(app, workspaces);
  const connected = workspaces.filter((entry) => entry.appId === view.appId);
  const ended = outcome && outcome.appId === view.appId && !outcome.workspaceId ? outcome : null;
  /* Back from Slack with the workspaces unread: the connection may be made, so it is not offered
   * again until they are read. */
  const unread = read.isError && view.before != null && !busy;

  let body: React.ReactNode = null;
  if (step === 'app') {
    body = (
      <Create
        principalKey={principalKey}
        manifest={setup?.manifest}
        values={view.values === true}
        busy={busy}
        heading={heading}
        onValues={(paste) => onView({ ...view, values: true, paste: paste ?? view.paste })}
        onSaved={(appId) => onView({ kind: 'setup', appId, paste: view.paste })}
        onCancel={onCancel}
      />
    );
  } else if (step === 'verify' && app) {
    body = (
      <Verify
        app={app}
        principalKey={principalKey}
        paste={
          view.paste ?? (setup?.manifest != null && !setup.manifest.settings.event_subscriptions)
        }
        eventsBaseUrl={setup?.eventsBaseUrl}
        installed={connected.some((entry) => entry.status === 'active')}
        arrived={view.returnTo != null && arrived}
        busy={busy}
        heading={heading}
        onValues={() => onValues(app.appId)}
        onSkip={view.returnTo ? undefined : () => onView({ ...view, skipped: true })}
        onDone={() => view.returnTo && onWorkspace(view.returnTo)}
      />
    );
  } else if (step === 'workspace' && app) {
    body = (
      <Body>
        <div className="flex flex-col gap-4">
          {heading(localize('com_ui_slack_workspaces_connect'))}
          <p className="text-text-secondary text-sm">{localize('com_ui_slack_workspace_help')}</p>
          {connected.some((entry) => entry.status === 'active') && (
            <p className="text-text-secondary text-sm">
              {localize('com_ui_slack_distribution')}{' '}
              <a
                className="text-text-primary inline-flex items-center gap-1 whitespace-nowrap underline"
                href={`https://api.slack.com/apps/${encodeURIComponent(app.appId)}/distribute`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {localize('com_ui_slack_distribution_link')}
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </p>
          )}
          {complete && !arrived && (
            <Alert variant="info" role="status">
              <p>{localize('com_ui_slack_check_missing')}</p>
              <Button
                type="button"
                variant="alert-action"
                disabled={busy}
                onClick={() => onView({ ...view, skipped: false })}
              >
                {localize('com_ui_slack_check_finish')}
              </Button>
            </Alert>
          )}
          {ended && !busy && (
            <Alert variant={ended.tone} role={ended.tone === 'info' ? 'status' : 'alert'}>
              {localize(ended.key)}
            </Alert>
          )}
          {unread ? (
            <ErrorCard
              message={localize('com_ui_slack_workspaces_load_error')}
              action={{ label: localize('com_ui_retry'), onClick: () => void read.refetch() }}
            />
          ) : (
            <div className="flex justify-end">
              <Button
                type="button"
                disabled={busy}
                aria-busy={busy}
                onClick={() => {
                  onView({ ...view, before: connected.map(connectionKey) });
                  onInstall(app.appId);
                }}
              >
                {busy && <Spinner className="size-4" aria-hidden="true" />}
                {localize('com_ui_slack_workspaces_connect')}
                <ExternalLink className="size-4" aria-hidden="true" />
              </Button>
            </div>
          )}
        </div>
      </Body>
    );
  } else if (step === 'agent' && workspace) {
    body = (
      <Agent
        principalKey={principalKey}
        workspaceId={workspace.workspaceId}
        busy={busy}
        heading={heading}
        onDone={() => onWorkspace(workspace.workspaceId)}
        onLeave={onLeave}
      />
    );
  }

  return (
    <>
      <Head>
        <Stepper
          steps={STEPS.map((key) => localize(LABELS[key]))}
          current={STEPS.indexOf(step)}
          label={localize('com_ui_slack_setup_progress')}
          done={localize('com_ui_done')}
        />
      </Head>
      {/* Keyed by step, not by phase: the two halves of step 1 share what was typed. */}
      <div key={step} data-settings-security-motion="phase" className="flex min-h-0 flex-col gap-4">
        {body}
      </div>
    </>
  );
}
