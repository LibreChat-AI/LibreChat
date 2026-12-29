/** Reply header naming what the server serves now: the app files, then this person's settings. */
export const APP_REVISION_HEADER = 'x-app-revision';

/** Reply header carrying the live RUM message-body rule when RUM capture or redaction is active. */
export const RUM_WITHHOLD_MESSAGE_BODIES_HEADER = 'x-rum-withhold-message-bodies';

/** Name of the page's `<meta>` tag holding the app files it was built from. */
export const APP_REVISION_META = 'app-revision';

export interface AppRevision {
  /** Opaque: two are only ever equal or different. */
  app: string;
  /** Absent on signed-out replies and wherever the server had no settings loaded. */
  settings?: string;
}

export interface AppRevisionReply extends AppRevision {
  /** The reply carried the startup config the app now uses. */
  applied?: boolean;
}

type Listener = (reply: AppRevisionReply) => void;
type RumWithholdListener = (withhold: boolean, settings?: string) => void;

const listeners = new Set<Listener>();
const rumWithholdListeners = new Set<RumWithholdListener>();
let appliedSettings: string | undefined;

/** The settings code of the most recently applied startup config, if any. */
export function getAppliedSettingsRevision(): string | undefined {
  return appliedSettings;
}

export function parseRumWithholdHeader(value: unknown): boolean | null {
  if (value === '1') return true;
  if (value === '0') return false;
  return null;
}

/** Calls `listener` whenever a reply carries `x-rum-withhold-message-bodies`. */
export function onRumWithholdMessageBodies(listener: RumWithholdListener): () => void {
  rumWithholdListeners.add(listener);
  return () => {
    rumWithholdListeners.delete(listener);
  };
}

export function reportRumWithholdMessageBodies(value: unknown, settings?: string): void {
  const withhold = parseRumWithholdHeader(value);
  if (withhold != null) rumWithholdListeners.forEach((listener) => listener(withhold, settings));
}

export function parseAppRevision(value: unknown): AppRevision | null {
  if (typeof value !== 'string' || value === '') {
    return null;
  }
  const [app, settings] = value.split('.');
  if (!app) {
    return null;
  }
  return settings ? { app, settings } : { app };
}

/** Calls `listener` with the revision of every reply that names one. Returns the unsubscribe. */
export function onAppRevision(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportAppRevision(value: unknown, applied?: boolean): void {
  const revision = parseAppRevision(value);
  if (applied) {
    appliedSettings = revision?.settings;
  }
  if (!revision || listeners.size === 0) {
    return;
  }
  const reply = applied ? { ...revision, applied } : revision;
  listeners.forEach((listener) => listener(reply));
}
