import { z } from 'zod';
import { channelSnowflakeSchema, readTwoFactorSetupToken } from 'librechat-data-provider';

export const REDIRECT_PARAM = 'redirect_to';
export const SESSION_KEY = 'post_login_redirect_to';

/** Matches `/login` as a full path segment, with optional basename prefix (e.g. `/librechat/login/2fa`) */
const LOGIN_PATH_RE = /(?:^|\/)login(?:\/|$)/;

/**
 * The URL parser removes every ASCII tab and newline before resolving, so a target
 * like `/\t/evil.com` would clear the prefix checks below and then resolve to
 * `//evil.com`. Reject C0 controls outright rather than trying to match the parser.
 */
function hasControlChar(url: string): boolean {
  for (let i = 0; i < url.length; i++) {
    if (url.charCodeAt(i) <= 0x1f) {
      return true;
    }
  }
  return false;
}

/** Confirms the target resolves to this origin, which is what the browser will actually navigate to */
function resolvesToSameOrigin(url: string): boolean {
  const origin = typeof window === 'undefined' ? undefined : window.location?.origin;
  if (origin == null || origin === 'null') {
    return false;
  }
  try {
    return new URL(url, origin).origin === origin;
  } catch {
    return false;
  }
}

interface PostLoginRedirectWindow extends Window {
  __librechatPostLoginRedirect?: string;
}

/**
 * Session storage is blocked outright in embedded and private contexts, where it throws on access
 * rather than returning null. The destination is a convenience, never a credential, so a blocked
 * store must never take down the sign-in that carries it: access degrades to an in-memory mirror,
 * which still reaches the hand-offs that stay inside the document.
 *
 * Storage stays authoritative whenever it answers, and the mirror is written only where storage
 * refused. Mirroring every write would let a destination that storage has since dropped come back
 * from the dead.
 */
const readStoredRedirect = (): string | null => {
  try {
    return window.sessionStorage.getItem(SESSION_KEY);
  } catch {
    return (window as PostLoginRedirectWindow).__librechatPostLoginRedirect ?? null;
  }
};

const writeStoredRedirect = (value: string): void => {
  try {
    window.sessionStorage.setItem(SESSION_KEY, value);
    delete (window as PostLoginRedirectWindow).__librechatPostLoginRedirect;
  } catch {
    (window as PostLoginRedirectWindow).__librechatPostLoginRedirect = value;
  }
};

const dropStoredRedirect = (): void => {
  delete (window as PostLoginRedirectWindow).__librechatPostLoginRedirect;
  try {
    window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore unavailable storage.
  }
};

/** Suffix rather than whole path, so a deployment served under a basename still matches. */
const SETUP_PATH_SUFFIX = '/login/2fa/setup';

/**
 * The mandatory enrollment screen holding a live setup token is a destination in its own right, so
 * it is exempt from the post-login redirects that would otherwise send an authenticated but
 * unenrolled user on to the app.
 *
 * The router matches case-insensitively and ignores a trailing slash, so recognising the route by
 * its exact spelling would strand anyone whose URL differs only in those: the screen renders, this
 * reports it unprotected, and the redirect pulls them off a live enrollment. Normalize the same way
 * the router does before comparing.
 */
export function isRequiredTwoFactorSetupRoute(): boolean {
  const pathname = window.location.pathname.toLowerCase().replace(/\/+$/, '');
  return pathname.endsWith(SETUP_PATH_SUFFIX) && !!readTwoFactorSetupToken();
}

/**
 * Whether the page asks for the code of a sign-in that is under way. An outside sign-in arrives here
 * with a page load, and a session check would take the person off it: to the login page, or into
 * the session of whoever used this browser before.
 */
export function isTwoFactorCodeRoute(): boolean {
  const { pathname, search } = window.location;
  return /\/login\/2fa\/*$/i.test(pathname) && !!new URLSearchParams(search).get('tempToken');
}

/** Whether the current page is a login route, so its `redirect_to` param is already in place. */
export function isLoginRoute(): boolean {
  return LOGIN_PATH_RE.test(window.location.pathname);
}

/** Validates that a redirect target is a safe relative path (not an absolute or protocol-relative URL) */
export function isSafeRedirect(url: string): boolean {
  if (hasControlChar(url)) {
    return false;
  }
  if (!url.startsWith('/') || url.startsWith('//') || url.includes('\\')) {
    return false;
  }
  const path = url.split('?')[0].split('#')[0];
  if (LOGIN_PATH_RE.test(path)) {
    return false;
  }
  return resolvesToSameOrigin(url);
}

/** The URL when it is Discord's own OAuth authorize page; any other server-supplied target is refused. */
export function discordAuthorizeURL(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const target = new URL(url);
    return target.origin === 'https://discord.com' && target.pathname === '/oauth2/authorize'
      ? target.href
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the post-login redirect from URL params and sessionStorage,
 * cleans up both sources, and returns the validated target (or null).
 */
export function getPostLoginRedirect(searchParams: URLSearchParams): string | null {
  const target = peekPostLoginRedirect(searchParams);
  dropStoredRedirect();
  const install = readPendingInstall();
  if (target && isInstallResume(target) && !install) return null;
  return target;
}

/** Drops a pending destination, so a later sign-in starts from a clean slate. */
export function clearPostLoginRedirect(): void {
  dropStoredRedirect();
}

export function peekPostLoginRedirect(searchParams: URLSearchParams): string | null {
  const urlRedirect = searchParams.get(REDIRECT_PARAM);
  const storedRedirect = readStoredRedirect();

  const target = urlRedirect ?? storedRedirect;

  if (target == null || !isSafeRedirect(target)) {
    return null;
  }

  return target;
}

/**
 * Prefixes an app-relative path with the deployment's `<base href>` so installs served
 * from a subdirectory navigate inside the router instead of to the host root. Reads the
 * same source the router uses for its basename, keeping full-page navigations aligned
 * with router navigations.
 */
export function withBasePath(path: string): string {
  if (typeof document === 'undefined') {
    return path;
  }
  const href = document.querySelector('base')?.getAttribute('href');
  if (href == null || href === '') {
    return path;
  }
  try {
    const base = new URL(href, window.location.origin).pathname.replace(/\/+$/, '');
    return base ? `${base}${path}` : path;
  } catch {
    return path;
  }
}

export function persistRedirectToSession(value: string): void {
  if (isSafeRedirect(value)) {
    writeStoredRedirect(value);
  }
}

/**
 * Router-relative path to the waiting sign-in page (`redirect=false`), carrying a safe return
 * address when supplied so manual auth flows never trigger automatic provider sign-in.
 */
export function manualLoginPath(redirectTo?: string | null): string {
  const params = new URLSearchParams({ redirect: 'false' });
  if (redirectTo && isSafeRedirect(redirectTo)) {
    params.set(REDIRECT_PARAM, redirectTo);
  }
  return `/login?${params.toString()}`;
}

/**
 * Full-page href to the waiting sign-in page for anchor links, prefixed with `<base href>` so
 * clicks, keyboard activation, and open-in-new-tab work under subdirectory deployments. When no
 * return address is passed, carries any safe destination already saved for this tab.
 */
export function manualLoginHref(
  redirectTo: string | null | undefined = peekPostLoginRedirect(
    new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search),
  ),
): string {
  return withBasePath(manualLoginPath(redirectTo));
}

const resumePath = '/channels/discord/install/resume';
const storageKey = 'discord-install-return';
export function isInstallResume(path: string): boolean {
  return path.startsWith(resumePath + '?');
}
type Identity = { id: string; tenantId?: string };

export function installDestination(search: string) {
  const params = new URLSearchParams(search);
  const app = channelSnowflakeSchema.safeParse(params.get('applicationId'));
  const guild = params.get('installationId');
  if (!app.success || (guild !== null && !z.uuid().safeParse(guild).success)) return null;
  const input = { applicationId: app.data, ...(guild ? { installationId: guild } : {}) };
  const path = resumePath + '?' + new URLSearchParams(input);
  if (!isSafeRedirect(path) || search !== path.slice(resumePath.length)) return null;
  return { input, path };
}

const pending = z.tuple([z.string(), z.string(), z.string().nullable(), z.number().int()]);

export function rememberInstall(path: string, user: Identity, expiresAt: number): boolean {
  if (!isInstallResume(path) || !installDestination(path.slice(resumePath.length))) return false;
  try {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([path, user.id, user.tenantId ?? null, expiresAt]),
    );
    sessionStorage.setItem(SESSION_KEY, path);
    return true;
  } catch {
    return false;
  }
}

function readPending(key: string): z.infer<typeof pending> | undefined {
  try {
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    const record = pending.safeParse(JSON.parse(saved));
    if (record.success && Date.now() < record.data[3]) return record.data;
    sessionStorage.removeItem(key);
  } catch {
    // Unavailable storage cannot resume an installation or a link.
  }
}

function readPendingInstall() {
  return readPending(storageKey);
}

export function takeInstall(path: string, user: Identity): number | undefined {
  try {
    const record = readPendingInstall();
    sessionStorage.removeItem(storageKey);
    if (!record) return;
    const [target, id, tenant, expiresAt] = record;
    if (target === path && id === user.id && tenant === (user.tenantId ?? null)) return expiresAt;
  } catch {
    return undefined;
  }
}

const linkPath = '/channels/link';
const linkKey = 'channel-link-return';

/** Sends the next sign-in back to the link page, for this account only, until `expiresAt`. */
/** Tab storage for the `/channels/link` ticket that survives a sign-in or a provider redirect. */
export const linkTicketKey = 'channel_link_pending_ticket';

export function rememberLink(user: Identity, expiresAt: number): boolean {
  try {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
    sessionStorage.setItem(
      linkKey,
      JSON.stringify([linkPath, user.id, user.tenantId ?? null, expiresAt]),
    );
    sessionStorage.setItem(SESSION_KEY, linkPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Consumes a pending link sign-in: `other` when a different account or tenant came back,
 * `none` when no link sign-in was pending (or it lapsed), `same` otherwise.
 */
export function takeLink(user: Identity): 'none' | 'same' | 'other' {
  const record = readPending(linkKey);
  try {
    sessionStorage.removeItem(linkKey);
  } catch {
    // Unavailable storage never held a record.
  }
  if (!record) return 'none';
  const [, id, tenant] = record;
  return id === user.id && tenant === (user.tenantId ?? null) ? 'same' : 'other';
}
