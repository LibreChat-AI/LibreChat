import { apiBaseUrl } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { isSafeRedirect } from '~/utils/redirect';

/** The providers this app has a connect flow for, by the segment of the callback path. */
export const providers = ['github', 'linear'] as const;
export type SetupProvider = (typeof providers)[number];

/** Each provider's name, as copy that speaks of it says it. */
export const providerLabels: Record<SetupProvider, TranslationKeys> = {
  github: 'com_ui_events_provider_github',
  linear: 'com_ui_events_provider_linear',
};

export const isProvider = (value: string | undefined): value is SetupProvider =>
  (providers as readonly string[]).includes(value ?? '');

/** As long as the server's install state lasts: a callback older than this cannot bind. */
export const MAX_AGE_MS = 10 * 60 * 1000;

const PENDING = 'events_connect_pending';
const RETURN = 'events_connect_return';
const STATE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CODE = /^[A-Za-z0-9_.~-]{1,512}$/;
const INSTALLATION = /^[1-9][0-9]{0,15}$/;
let staged: Pending | null | undefined;

/**
 * What a provider handed the callback address: an authorization code and the state the install
 * link carried, the installation where the provider named one, or word that the person
 * cancelled. It lives in the tab's storage only for the trip through sign-in.
 */
export interface Pending {
  provider: SetupProvider;
  state: string;
  code?: string;
  installation?: string;
  cancelled?: boolean;
  savedAt: number;
}

export const isInstallation = (value: string): boolean => INSTALLATION.test(value);

/** Reads a callback's query. `undefined` when it is not one: nothing is guessed from a part. */
export function fromQuery(
  provider: SetupProvider,
  search: string,
  now = Date.now(),
): Pending | undefined {
  const query = new URLSearchParams(search);
  const state = query.get('state') ?? '';
  if (!STATE.test(state) || state.length > 2048) {
    return undefined;
  }
  const code = query.get('code') ?? '';
  const installation = query.get('installation_id') ?? '';
  if (query.has('error')) {
    return { provider, state, cancelled: true, savedAt: now };
  }
  if (!CODE.test(code)) {
    return undefined;
  }
  return {
    provider,
    state,
    code,
    ...(INSTALLATION.test(installation) && { installation }),
    savedAt: now,
  };
}

function stored(now: number): Pending | undefined {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(PENDING) ?? 'null') as Pending | null;
    if (
      saved != null &&
      isProvider(saved.provider) &&
      typeof saved.state === 'string' &&
      STATE.test(saved.state) &&
      (saved.cancelled === true || (typeof saved.code === 'string' && CODE.test(saved.code))) &&
      (saved.installation == null || INSTALLATION.test(saved.installation)) &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= now &&
      now - saved.savedAt < MAX_AGE_MS
    ) {
      return saved;
    }
    window.sessionStorage.removeItem(PENDING);
  } catch {
    /* Unreadable or blocked tab storage is an absent callback. */
  }
  return undefined;
}

export function clear(): void {
  staged = undefined;
  try {
    window.sessionStorage.removeItem(PENDING);
  } catch {
    /* Tab storage may be unavailable. */
  }
}

/** Scrub the provider's address before the browser router snapshots it. */
export function stage(provider: string | undefined, now = Date.now()): void {
  const { search, hash, pathname } = window.location;
  if (!search && !hash) {
    return;
  }
  window.history.replaceState(window.history.state, '', pathname);
  if (!search || !isProvider(provider)) {
    return;
  }
  const pending = fromQuery(provider, search, now);
  try {
    if (pending) {
      window.sessionStorage.setItem(PENDING, JSON.stringify(pending));
    } else {
      window.sessionStorage.removeItem(PENDING);
    }
    staged = undefined;
  } catch {
    // The callback still works in this page load.
    staged = pending ?? null;
  }
}

/** Read the staged callback, or recover the one saved for the trip through sign-in. */
export function take(provider: string | undefined, now = Date.now()): Pending | undefined {
  stage(provider, now);
  if (!isProvider(provider)) {
    return undefined;
  }
  const saved = staged === undefined ? stored(now) : staged;
  return saved?.provider === provider && saved.savedAt <= now && now - saved.savedAt < MAX_AGE_MS
    ? saved
    : undefined;
}

/** Where the person was when they left to connect, so the callback can lead back there. */
export function remember(path: string): void {
  try {
    window.sessionStorage.setItem(RETURN, path);
  } catch {
    /* Without it the callback offers the app's start instead. */
  }
}

const isConnectPath = (path: string): boolean => path.toLowerCase().includes('/events/connect');

/** The remembered place, only when it is a path inside this app. */
export function returnPath(): string | undefined {
  try {
    const path = window.sessionStorage.getItem(RETURN) ?? '';
    return isSafeRedirect(path) && !isConnectPath(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** The address a provider's app must return to: this app's connect page for that provider. */
export function callbackUrl(provider: SetupProvider): string {
  return new URL(`${apiBaseUrl()}/events/connect/${provider}`, window.location.origin).href;
}

/**
 * Leaves for a provider's page, remembering where from. Only an https address is followed, so
 * a link that is not a provider's page goes nowhere; `false` says it was not followed.
 */
export function leave(url: string, go: (url: string) => void): boolean {
  try {
    if (new URL(url).protocol !== 'https:') {
      return false;
    }
  } catch {
    return false;
  }
  if (!isConnectPath(window.location.pathname)) {
    remember(`${window.location.pathname}${window.location.search}`);
  } else if (!returnPath()) {
    try {
      window.sessionStorage.removeItem(RETURN);
    } catch {
      /* Tab storage may be unavailable. */
    }
  }
  go(url);
  return true;
}
