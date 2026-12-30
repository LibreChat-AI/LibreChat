import type { SlackAppRegistration, SlackWorkspace } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

export const STEPS = ['app', 'verify', 'workspace', 'agent'] as const;

export type Step = (typeof STEPS)[number];

/** Where the setup stands. Everything but what the person chose comes from the server. */
export type SetupView = {
  kind: 'setup';
  /** The saved app being set up; absent while a new one is created. */
  appId?: string;
  /** The workspace whose agent is being chosen. */
  workspaceId?: string;
  /** Step 1: the four values, after the app was made in Slack. */
  values?: boolean;
  /** The manifest the app was made from had no addresses, so step 2 pastes a second one. */
  paste?: boolean;
  /** The person went on although Slack's check had not arrived. */
  skipped?: boolean;
  /** Opened from a workspace to finish Slack's check, which is all that is left to do. */
  returnTo?: string;
  /** The app's workspaces when Add to workspace was pressed, to tell the new one apart. */
  before?: string[];
};

/** How the last Add to workspace ended without a connection, and what it was for. */
export type Outcome = {
  appId?: string;
  workspaceId?: string;
  key: TranslationKeys;
  /** A cancellation is a choice; only a failure reads as an error. */
  tone: 'info' | 'error';
};

/** Slack reached this app: its address check arrived, or one of its workspaces had a message. */
export function checked(app: SlackAppRegistration, workspaces: SlackWorkspace[]): boolean {
  return (
    app.eventsVerifiedAt != null ||
    workspaces.some((workspace) => workspace.appId === app.appId && workspace.lastEventAt != null)
  );
}

/** A connection to one workspace; a reconnect gives it a new revision. */
export function connectionKey({ workspaceId, revision }: SlackWorkspace): string {
  return `${workspaceId}:${revision}`;
}

/** The workspace the setup is about: the chosen one, or the one Add to workspace just made. */
export function target(view: SetupView, workspaces: SlackWorkspace[]): SlackWorkspace | undefined {
  const { appId, workspaceId, before } = view;
  if (workspaceId) return workspaces.find((workspace) => workspace.workspaceId === workspaceId);
  if (!before) return undefined;
  return workspaces.find(
    (workspace) =>
      workspace.appId === appId &&
      workspace.status === 'active' &&
      !before.includes(connectionKey(workspace)),
  );
}

export function currentStep(
  view: SetupView,
  app: SlackAppRegistration | undefined,
  workspaces: SlackWorkspace[],
): Step {
  if (!view.appId) return 'app';
  if (target(view, workspaces)) return 'agent';
  if (view.returnTo) return 'verify';
  if (view.skipped || (app && checked(app, workspaces))) return 'workspace';
  return 'verify';
}

/** The view the back button returns to, or none when back leaves the setup. */
export function previousSetup(
  view: SetupView,
  app: SlackAppRegistration | undefined,
  workspaces: SlackWorkspace[],
): SetupView | null {
  if (!view.appId) return view.values ? { ...view, values: false } : null;
  const step = currentStep(view, app, workspaces);
  if (step !== 'workspace' || !app || checked(app, workspaces)) return null;
  return { ...view, skipped: false };
}
