/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, { AxiosHeaders } from 'axios';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type * as t from './types';
import {
  parseAppRevision,
  reportAppRevision,
  APP_REVISION_HEADER,
  reportRumWithholdMessageBodies,
  RUM_WITHHOLD_MESSAGE_BODIES_HEADER,
} from './revision';
import { TWO_FACTOR_ENROLLMENT_REQUIRED_CODE, AUTH_SESSION_CHECK_UNAVAILABLE } from './config';
import { persistTwoFactorSetupToken } from './twoFactor';
import { setTokenHeader } from './headers-helpers';
import { getClientLimit } from './clientLimits';
import * as endpoints from './api-endpoints';

async function _get<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.get(url, { ...options });
  return response.data;
}

async function _getResponse<T = unknown>(
  url: string,
  options?: AxiosRequestConfig,
): Promise<AxiosResponse<T>> {
  return await axios.get<T>(url, { ...options });
}

async function _post(url: string, data?: any, options?: RetryableAxiosRequestConfig) {
  const response = await axios.post(url, JSON.stringify(data), {
    ...options,
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _postMultiPart(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
}

async function _postTTS(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
    responseType: 'arraybuffer',
  });
  return response.data;
}

async function _put(url: string, data?: any) {
  const response = await axios.put(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _delete<T>(url: string): Promise<T> {
  const response = await axios.delete(url);
  return response.data;
}

async function _deleteWithOptions<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.delete(url, { ...options });
  return response.data;
}

async function _patch(url: string, data?: any) {
  const response = await axios.patch(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

const AUTH_RECOVERY_EVENT = 'authRecovery';
const AUTH_REDIRECT_EVENT = 'authRedirectStarted';
const AUTH_UNAVAILABLE_EVENT = 'authSessionUnavailable';
const AUTH_SESSION_MISMATCH_EVENT = 'authSessionMismatch';
const AUTH_REDIRECT_DEDUPE_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000;

type AuthSessionIdentity = {
  userId: string;
  tenantId: string | null;
  hasTenant: boolean;
};

type AuthSessionUser = Partial<Pick<t.TUser, 'id' | 'tenantId'>> & {
  _id?: string;
};

type RetryableAxiosRequestConfig = AxiosRequestConfig & {
  _retry?: boolean;
  _managedRefresh?: boolean;
  /** The auth generation the request was first sent in. A replay keeps it. */
  _authGeneration?: number;
};

type AuthRecoveryState = {
  lastRedirectStartedAt: number;
  refreshPromise: Promise<string | null> | null;
  /** Registered by the app: true while a failed logout may still hold the refresh cookie. */
  logoutPending?: () => boolean;
  generation: number;
  /** Aborts the refresh requests sent in the current generation. */
  refreshAbort?: AbortController;
  /** Active account identity for this tab, compared on refresh to detect account switches. */
  sessionIdentity?: AuthSessionIdentity | null;
  /** Last known user id in this tab, kept across teardown so departing writes/logouts respect storage ownership. */
  lastKnownUserId?: string | null;
};

type RefreshFailureClassification = 'unavailable' | 'denied';

/** A 408 or 429 means the server could not run the check, so the session stays active. */
const UNAVAILABLE_CLIENT_STATUSES = new Set([408, 429]);

const classifyRefreshFailure = (error: unknown): RefreshFailureClassification => {
  const status = (error as { response?: { status?: unknown } } | undefined)?.response?.status;
  const isDenial =
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    !UNAVAILABLE_CLIENT_STATUSES.has(status);
  return isDenial ? 'denied' : 'unavailable';
};

const isSessionCheckUnavailableResponse = (error: unknown): boolean => {
  const response = (error as { response?: { status?: number; data?: unknown } } | undefined)
    ?.response;
  const code = (response?.data as { code?: unknown } | undefined)?.code;
  return response?.status === 503 && code === AUTH_SESSION_CHECK_UNAVAILABLE;
};

const AUTH_SESSION_UNAVAILABLE_MARKER = '__authSessionUnavailable';

type MarkedUnavailable = { [AUTH_SESSION_UNAVAILABLE_MARKER]?: true };

/** Marks the original 401 so callers can distinguish it from a session denial. */
const markAuthSessionUnavailable = <T>(target: T): T => {
  if (target != null && typeof target === 'object') {
    (target as MarkedUnavailable)[AUTH_SESSION_UNAVAILABLE_MARKER] = true;
  }
  return target;
};

const isAuthSessionUnavailableError = (error: unknown): boolean =>
  isSessionCheckUnavailableResponse(error) ||
  (error != null &&
    typeof error === 'object' &&
    (error as MarkedUnavailable)[AUTH_SESSION_UNAVAILABLE_MARKER] === true);

type AuthRecoveryWindow = Window & {
  __librechatAuthRecovery?: AuthRecoveryState;
};

/** A refresh that settles after a session boundary could rotate the cookie of the session that
 * ended, so a boundary aborts it. */
const getRefreshSignal = (): AbortSignal | undefined => {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const state = getAuthRecoveryState();
  state.refreshAbort ??= new AbortController();
  return state.refreshAbort.signal;
};

/** A hung refresh gates every API call through the deduped recovery promise, so it must reject. */
const refreshToken = (
  retry?: boolean,
  config?: RetryableAxiosRequestConfig,
): Promise<t.TRefreshTokenResponse | undefined> =>
  _post(endpoints.refreshToken(retry), undefined, {
    timeout: getClientLimit('refreshMs'),
    signal: getRefreshSignal(),
    ...config,
  });

const SHARE_PAGE_PATH_REGEX = /^\/share\/[^/]+\/?$/;
const SHARED_MESSAGES_PATH_REGEX = /^\/api\/share\/[^/]+$/;
const SHARE_FORK_PATH_REGEX = /^\/api\/share\/[^/]+\/fork$/;

const normalizePathname = (pathname: string) =>
  pathname.startsWith('/') ? pathname : `/${pathname}`;

const stripBasePath = (pathname: string) => {
  const normalizedPathname = normalizePathname(pathname);
  const baseUrl = endpoints.apiBaseUrl();
  if (!baseUrl) {
    return normalizedPathname;
  }

  let basePathname = baseUrl;
  if (/^https?:\/\//i.test(baseUrl)) {
    try {
      basePathname = new URL(baseUrl).pathname.replace(/\/+$/, '');
    } catch {
      basePathname = baseUrl;
    }
  }
  if (!basePathname || basePathname === '/') {
    return normalizedPathname;
  }

  const normalizedBaseUrl = normalizePathname(basePathname);
  if (
    normalizedPathname === normalizedBaseUrl ||
    normalizedPathname.startsWith(`${normalizedBaseUrl}/`)
  ) {
    return normalizedPathname.slice(normalizedBaseUrl.length) || '/';
  }
  return normalizedPathname;
};

const isSharePage = () => SHARE_PAGE_PATH_REGEX.test(stripBasePath(window.location.pathname));

const getRequestPathname = (url?: string) => {
  if (typeof url !== 'string') {
    return '';
  }
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? '';
  }
};

const isSharedMessagesRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'get' &&
  SHARED_MESSAGES_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

/** The "continue this chat" fork is a deliberate authenticated action initiated
 *  from a share page, so it must reach auth recovery/redirect like the shared
 *  data request — otherwise a logged-out (or cold-loaded) viewer's 401 is
 *  rejected silently instead of routing them through login. */
const isShareForkRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'post' &&
  SHARE_FORK_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

const dispatchTokenUpdatedEvent = (token: string) => {
  setTokenHeader(token);
  clearAuthRedirectStartedAt();
  window.dispatchEvent(new CustomEvent('tokenUpdated', { detail: token }));
};

const getAuthRecoveryState = (): AuthRecoveryState => {
  const browserWindow = window as AuthRecoveryWindow;
  browserWindow.__librechatAuthRecovery ??= {
    lastRedirectStartedAt: 0,
    refreshPromise: null,
    generation: 0,
  };
  return browserWindow.__librechatAuthRecovery;
};

const getAuthGeneration = (): number =>
  typeof window === 'undefined' ? 0 : getAuthRecoveryState().generation;

const advanceAuthGeneration = (): number => {
  if (typeof window === 'undefined') {
    return 0;
  }
  const state = getAuthRecoveryState();
  state.generation += 1;
  // Joining the old refresh would treat its stale result as a denial.
  state.refreshPromise = null;
  // Callers check the generation before they read an abort error.
  state.refreshAbort?.abort();
  state.refreshAbort = undefined;
  return state.generation;
};

const dispatchAuthUnavailableEvent = () => {
  window.dispatchEvent(new CustomEvent(AUTH_UNAVAILABLE_EVENT));
};

const getAuthRedirectStartedAt = () => getAuthRecoveryState().lastRedirectStartedAt;

const setAuthRedirectStartedAt = () => {
  getAuthRecoveryState().lastRedirectStartedAt = Date.now();
};

const clearAuthRedirectStartedAt = () => {
  getAuthRecoveryState().lastRedirectStartedAt = 0;
};

/** Redirect tracking stays tab-local so one tab leaving never suppresses another tab's redirect. */
const isAuthRedirectInProgress = () => {
  const startedAt = getAuthRedirectStartedAt();
  return (
    Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < AUTH_REDIRECT_DEDUPE_MS
  );
};

const normalizeIdentityPart = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const decodeJwtPayload = (token: string): Record<string, unknown> | null => {
  const payload = token.split('.')[1];
  if (!payload) {
    return null;
  }

  try {
    const normalizedPayload = payload.replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = normalizedPayload.padEnd(
      normalizedPayload.length + ((4 - (normalizedPayload.length % 4)) % 4),
      '=',
    );
    const decoded = JSON.parse(window.atob(paddedPayload));
    return decoded != null && typeof decoded === 'object'
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const extractAuthSessionIdentity = (
  user?: AuthSessionUser | null,
  token?: string,
): AuthSessionIdentity | null => {
  if (user != null && typeof user === 'object') {
    const userId = normalizeIdentityPart(user.id) ?? normalizeIdentityPart(user._id);
    if (userId) {
      return {
        userId,
        tenantId: normalizeIdentityPart(user.tenantId),
        hasTenant: true,
      };
    }
  }

  if (typeof token === 'string' && token.length > 0) {
    const jwtId = normalizeIdentityPart(decodeJwtPayload(token)?.id);
    if (jwtId) {
      return {
        userId: jwtId,
        tenantId: null,
        hasTenant: false,
      };
    }
  }

  return null;
};

const setAuthSessionIdentity = (user?: AuthSessionUser | null, token?: string): void => {
  if (typeof window === 'undefined') {
    return;
  }
  const identity = extractAuthSessionIdentity(user, token);
  if (!identity) {
    return;
  }
  const state = getAuthRecoveryState();
  state.sessionIdentity = identity;
  state.lastKnownUserId = identity.userId;
  state.lastRedirectStartedAt = 0;
};

const getAuthSessionIdentity = (): { userId: string; tenantId: string | null } | null => {
  if (typeof window === 'undefined') {
    return null;
  }
  const identity = getAuthRecoveryState().sessionIdentity;
  if (!identity) {
    return null;
  }
  return { userId: identity.userId, tenantId: identity.tenantId };
};

const getAuthStorageOwnerUserId = (): string | null => {
  if (typeof window === 'undefined') {
    return null;
  }
  const state = getAuthRecoveryState();
  return state.sessionIdentity?.userId ?? state.lastKnownUserId ?? null;
};

const clearAuthSessionIdentity = (options?: { retainOwner?: boolean }): void => {
  if (typeof window === 'undefined') {
    return;
  }
  const state = getAuthRecoveryState();
  state.sessionIdentity = null;
  if (options?.retainOwner !== true) {
    state.lastKnownUserId = null;
  }
};

const isSessionIdentityMismatch = (
  current: AuthSessionIdentity | null | undefined,
  incoming: AuthSessionIdentity | null,
): boolean => {
  if (!current || !incoming) {
    return false;
  }
  if (incoming.userId !== current.userId) {
    return true;
  }
  return current.hasTenant && incoming.hasTenant && incoming.tenantId !== current.tenantId;
};

const PUBLIC_OR_AUTH_RELOAD_PATH =
  /^\/(?:share|login|register|oauth|verify|forgot-password|reset-password)(?:\/|$)/i;

const reloadForAccountSwitch = (): void => {
  const stripped = stripBasePath(window.location.pathname);
  if (PUBLIC_OR_AUTH_RELOAD_PATH.test(stripped)) {
    window.location.reload();
    return;
  }
  window.location.replace(`${endpoints.apiBaseUrl()}/c/new`);
};

/**
 * Checks whether a refresh answer belongs to a different account or tenant than this tab holds.
 * When it does, drops the bearer, advances the auth generation, notifies the app to clear tab
 * state, and reloads so the tab switches cleanly to the signed-in account without replaying work.
 */
const rejectIfSessionIdentityMismatch = (
  response: t.TRefreshTokenResponse | undefined,
  token?: string,
): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }
  const state = getAuthRecoveryState();
  const incoming = extractAuthSessionIdentity(response?.user, token ?? response?.token);
  if (!incoming) {
    return false;
  }
  if (!state.sessionIdentity) {
    state.sessionIdentity = incoming;
    return false;
  }
  if (!isSessionIdentityMismatch(state.sessionIdentity, incoming)) {
    if (!state.sessionIdentity.hasTenant && incoming.hasTenant) {
      state.sessionIdentity = incoming;
    }
    return false;
  }

  setTokenHeader(undefined);
  advanceAuthGeneration();
  state.sessionIdentity = null;

  if (isAuthRedirectInProgress()) {
    return true;
  }

  setAuthRedirectStartedAt();
  const mismatchEvent = new CustomEvent(AUTH_SESSION_MISMATCH_EVENT, {
    cancelable: true,
    detail: { userId: incoming.userId, tenantId: incoming.tenantId },
  });
  window.dispatchEvent(mismatchEvent);
  if (!mismatchEvent.defaultPrevented) {
    reloadForAccountSwitch();
  }
  return true;
};

/** Stream transports surface the body as text, while axios and fetch have already parsed it. */
const parseSetupPayload = (payload: unknown): unknown => {
  if (typeof payload !== 'string') {
    return payload;
  }

  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
};

const getTwoFactorSetupToken = (payload: unknown): string | null => {
  if (typeof payload !== 'object' || payload == null) {
    return null;
  }

  const response = payload as {
    code?: unknown;
    twoFASetupRequired?: unknown;
    tempToken?: unknown;
  };
  if (
    response.code !== TWO_FACTOR_ENROLLMENT_REQUIRED_CODE ||
    response.twoFASetupRequired !== true ||
    typeof response.tempToken !== 'string' ||
    !response.tempToken.trim()
  ) {
    return null;
  }

  return response.tempToken.trim();
};

const redirectToTwoFactorSetupOnce = (tempToken: string) => {
  const isDurable = persistTwoFactorSetupToken(tempToken);
  setTokenHeader(undefined);
  if (isAuthRedirectInProgress()) {
    return;
  }

  const loginRedirect = endpoints.buildLoginRedirectUrl();
  const redirectTo = new URL(loginRedirect, window.location.origin).searchParams.get('redirect_to');
  const searchParams = new URLSearchParams();
  if (redirectTo) {
    searchParams.set('redirect_to', redirectTo);
  }
  const query = searchParams.toString();

  const href = `${endpoints.apiBaseUrl()}/login/2fa/setup${query ? `?${query}` : ''}`;
  setAuthRedirectStartedAt();
  window.dispatchEvent(
    new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href, inDocument: !isDurable } }),
  );
  if (isDurable) {
    window.location.href = href;
    return;
  }

  /**
   * Session storage refused the token, so only the in-memory mirror holds it and replacing the
   * document would throw it away, stranding the setup screen on its expired state. Move the router
   * instead: the history entry is the same one the hard navigation would have produced, and the
   * router picks it up either from this event or, if it has yet to mount, from the location.
   *
   * The document surviving is also why the event above reports the hand-off as in-document: the
   * session this redirect replaces would otherwise live on in whatever state the app already
   * holds, which a replaced document would have discarded.
   */
  window.history.pushState(null, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
};

const dispatchAuthRecoveryEvent = (state: 'started' | 'finished') => {
  window.dispatchEvent(new CustomEvent(AUTH_RECOVERY_EVENT, { detail: { state } }));
};

const setRequestAuthorizationHeader = (config: AxiosRequestConfig, token: string) => {
  const headers = (config.headers ?? {}) as Record<string, string>;
  headers['Authorization'] = `Bearer ${token}`;
  config.headers = headers;
};

const isAuthRecoveryEndpoint = (url?: string) =>
  url?.includes('/api/auth/2fa') === true ||
  url?.includes('/api/auth/logout') === true ||
  url?.includes('/api/auth/refresh') === true;

const startAuthRecovery = (retryRefresh?: boolean) => {
  const state = getAuthRecoveryState();
  if (state.refreshPromise) {
    return state.refreshPromise;
  }

  const requestGeneration = state.generation;
  dispatchAuthRecoveryEvent('started');
  const refreshPromise: Promise<string | null> = refreshToken(retryRefresh, {
    _managedRefresh: true,
  })
    .then((response) => {
      if (state.generation !== requestGeneration) {
        return null;
      }
      const setupToken = getTwoFactorSetupToken(response);
      if (setupToken) {
        redirectToTwoFactorSetupOnce(setupToken);
        return null;
      }
      const token = response?.token ?? '';
      if (!token) {
        return null;
      }
      if (rejectIfSessionIdentityMismatch(response, token)) {
        return null;
      }
      dispatchTokenUpdatedEvent(token);
      return token;
    })
    .finally(() => {
      // An older refresh can settle while a newer one is still running.
      if (state.refreshPromise === refreshPromise) {
        state.refreshPromise = null;
      }
      dispatchAuthRecoveryEvent('finished');
    });

  state.refreshPromise = refreshPromise;
  return refreshPromise;
};

/** The app owns the logout mark; the interceptor only asks whether one is set. */
const setLogoutPendingCheck = (check: () => boolean) => {
  getAuthRecoveryState().logoutPending = check;
};

const redirectToLoginOnce = () => {
  if (isAuthRedirectInProgress()) {
    return;
  }

  const href = endpoints.apiBaseUrl() + endpoints.buildLoginRedirectUrl();
  setAuthRedirectStartedAt();
  window.dispatchEvent(
    new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href, inDocument: false } }),
  );
  window.location.href = href;
};

const parseBearerToken = (authorization: unknown) => {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
};

const getBearerToken = () => parseBearerToken(axios.defaults.headers.common['Authorization']);

const getRequestBearerToken = ({ headers }: AxiosRequestConfig) =>
  parseBearerToken(
    headers instanceof AxiosHeaders ? headers.get('Authorization') : headers?.['Authorization'],
  );

/**
 * A request dispatched before a refresh settled can be answered after it. That 401 describes the
 * bearer the request carried, not the one now in use, so the request is replayed with the current
 * bearer instead of starting a second refresh for a session that has already recovered.
 */
const getSupersedingToken = (sentToken: string | null) => {
  if (!sentToken || getAuthRecoveryState().refreshPromise) {
    return null;
  }
  const currentToken = getBearerToken();
  return currentToken && currentToken !== sentToken ? currentToken : null;
};

const getJwtExpiryMs = (token: string) => {
  const decodedPayload = decodeJwtPayload(token);
  return typeof decodedPayload?.exp === 'number' ? decodedPayload.exp * 1000 : null;
};

const shouldRefreshBeforeRequest = (url?: string) => {
  if (isAuthRecoveryEndpoint(url) || isAuthRedirectInProgress()) {
    return false;
  }

  const token = getBearerToken();
  if (!token) {
    return false;
  }

  const expiresAt = getJwtExpiryMs(token);
  if (expiresAt == null) {
    return false;
  }

  const timeUntilExpiry = expiresAt - Date.now();
  return timeUntilExpiry > 0 && timeUntilExpiry <= TOKEN_REFRESH_BUFFER_MS;
};

// An error without an HTTP response bypasses Axios's 401 recovery.
class AuthSessionEndedError extends Error {
  readonly code = 'AUTH_SESSION_ENDED';
  constructor() {
    super('Auth session ended');
    this.name = 'AuthSessionEndedError';
  }
}

/**
 * Returns `null` to keep the current token. Rejects requests still using a denied token.
 * The caller has already rejected a request whose session ended while it waited.
 */
const handleProactiveRefreshFailure = (
  error: unknown,
  tokenAtStart: string | null,
): string | null => {
  if (classifyRefreshFailure(error) === 'unavailable') {
    dispatchAuthUnavailableEvent();
    return null;
  }

  // A refresh in the same session can replace the bearer while this one fails.
  const currentToken = getBearerToken();
  if (currentToken && currentToken !== tokenAtStart) {
    return currentToken;
  }

  // Auth is optional on a share page, so its own 401 decides whether login is needed.
  if (isSharePage()) {
    return null;
  }

  advanceAuthGeneration();
  redirectToLoginOnce();
  throw new AuthSessionEndedError();
};

/** A request queued in one session must not be sent in the next one, under another bearer. */
const waitForProactiveRefresh = async (
  refresh: Promise<string | null>,
  tokenAtStart: string | null,
): Promise<string | null> => {
  const requestGeneration = getAuthGeneration();
  let token: string | null;
  try {
    token = await refresh;
  } catch (error) {
    if (getAuthGeneration() !== requestGeneration) {
      throw new AuthSessionEndedError();
    }
    return handleProactiveRefreshFailure(error, tokenAtStart);
  }
  if (getAuthGeneration() !== requestGeneration) {
    throw new AuthSessionEndedError();
  }
  return token;
};

const refreshBeforeRequest = async (url?: string) => {
  const state = getAuthRecoveryState();
  const tokenAtStart = getBearerToken();
  if (state.refreshPromise && !isAuthRecoveryEndpoint(url)) {
    return waitForProactiveRefresh(state.refreshPromise, tokenAtStart);
  }

  if (!shouldRefreshBeforeRequest(url)) {
    return null;
  }

  return waitForProactiveRefresh(startAuthRecovery(false), tokenAtStart);
};

const withAuthorization = (options: RequestInit | undefined, token: string | null): RequestInit => {
  const headers = new Headers(options?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return { ...options, headers };
};

/**
 * Enforcement reaches the SSE hooks as an error event rather than a `Response`, because the stream
 * transport is a raw `XMLHttpRequest` with neither the axios interceptor nor `_authenticatedFetch`
 * in front of it. They hand the event body here so an enrollment 403 opens setup instead of being
 * reported as a generic transport failure and retried against a condition that cannot clear.
 */
const redirectIfTwoFactorSetupPayload = (payload: unknown): boolean => {
  const setupToken = getTwoFactorSetupToken(parseSetupPayload(payload));
  if (!setupToken) {
    return false;
  }

  redirectToTwoFactorSetupOnce(setupToken);
  return true;
};

const redirectIfTwoFactorSetupRequired = async (response: Response): Promise<boolean> => {
  if (response.status !== 403) {
    return false;
  }

  return redirectIfTwoFactorSetupPayload(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
};

const needsAuthRecovery = (response: Response, url: string) =>
  response.status === 401 &&
  !isAuthRecoveryEndpoint(url) &&
  !isAuthRedirectInProgress() &&
  getBearerToken() != null;

async function _authenticatedFetch(url: string, options?: RequestInit): Promise<Response> {
  if (typeof window === 'undefined') {
    return fetch(url, options);
  }

  url = endpoints.resolveAppUrl(url);
  const token = (await refreshBeforeRequest(url)) ?? getBearerToken();
  const requestGeneration = getAuthGeneration();
  let response = await fetch(url, withAuthorization(options, token));
  if ((await redirectIfTwoFactorSetupRequired(response)) || !needsAuthRecovery(response, url)) {
    return response;
  }
  if (getAuthGeneration() !== requestGeneration) {
    return response;
  }

  const supersedingToken = getSupersedingToken(token);
  if (supersedingToken) {
    await response.body?.cancel().catch(() => undefined);
    response = await fetch(url, withAuthorization(options, supersedingToken));
    if ((await redirectIfTwoFactorSetupRequired(response)) || !needsAuthRecovery(response, url)) {
      return response;
    }
  }

  let refreshedToken: string | null;
  try {
    refreshedToken = await startAuthRecovery(false);
  } catch (refreshError) {
    if (getAuthGeneration() !== requestGeneration) {
      return response;
    }
    if (classifyRefreshFailure(refreshError) === 'unavailable') {
      dispatchAuthUnavailableEvent();
      return markAuthSessionUnavailable(response);
    }
    advanceAuthGeneration();
    redirectToLoginOnce();
    return response;
  }

  if (getAuthGeneration() !== requestGeneration) {
    return response;
  }

  if (!refreshedToken) {
    advanceAuthGeneration();
    redirectToLoginOnce();
    return response;
  }

  await response.body?.cancel().catch(() => undefined);
  const retriedResponse = await fetch(url, withAuthorization(options, refreshedToken));
  await redirectIfTwoFactorSetupRequired(retriedResponse);
  return retriedResponse;
}

if (typeof window !== 'undefined') {
  /** Auth is a bearer token and no route reads an XSRF header. Axios 1.21+ otherwise awaits
   *  `cookieStore.get` before every same-origin send, and a browser whose cookie store never
   *  answers then strands every request behind it. */
  axios.defaults.withXSRFToken = false;

  axios.interceptors.request.use(async (config) => {
    /** Stored file paths and attachment hrefs are root-relative (`/api/files/...`), which
     *  `<base href>` does not cover; endpoint helpers already carry the base, so this is idempotent. */
    config.url = endpoints.resolveAppUrl(config.url);
    const token = await refreshBeforeRequest(config.url);
    if (token) {
      setRequestAuthorizationHeader(config, token);
    }
    (config as RetryableAxiosRequestConfig)._authGeneration ??= getAuthGeneration();
    return config;
  });

  axios.interceptors.response.use(
    (response) => {
      const revision = response.headers?.[APP_REVISION_HEADER];
      reportRumWithholdMessageBodies(
        response.headers?.[RUM_WITHHOLD_MESSAGE_BODIES_HEADER],
        parseAppRevision(revision)?.settings,
      );
      reportAppRevision(revision);
      return response;
    },
    async (error) => {
      const originalRequest = error.config as RetryableAxiosRequestConfig | undefined;
      if (!error.response) {
        return Promise.reject(error);
      }
      const revision = error.response.headers?.[APP_REVISION_HEADER];
      reportRumWithholdMessageBodies(
        error.response.headers?.[RUM_WITHHOLD_MESSAGE_BODIES_HEADER],
        parseAppRevision(revision)?.settings,
      );
      reportAppRevision(revision);
      if (!originalRequest) {
        return Promise.reject(error);
      }

      if (error.response.status === 403) {
        const setupToken = getTwoFactorSetupToken(error.response.data);
        if (setupToken) {
          redirectToTwoFactorSetupOnce(setupToken);
          return Promise.reject(error);
        }
      }

      const isRefreshRequest = originalRequest.url?.includes('/api/auth/refresh') === true;
      if (isAuthRecoveryEndpoint(originalRequest.url) && !isRefreshRequest) {
        return Promise.reject(error);
      }

      // Retrying a managed refresh here can loop after its promise is cleared.
      if (isRefreshRequest && originalRequest._managedRefresh) {
        return Promise.reject(error);
      }

      /** Skip refresh when the Authorization header has been cleared (e.g. during logout),
       *  but allow the shared link data request to proceed so private shares can still
       *  recover auth/redirect without unrelated share-page queries forcing login. */
      if (!axios.defaults.headers.common['Authorization']) {
        if (
          !(
            isSharePage() &&
            (isSharedMessagesRequest(originalRequest.url, originalRequest.method) ||
              isShareForkRequest(originalRequest.url, originalRequest.method))
          )
        ) {
          return Promise.reject(error);
        }
        /** A failed logout may have left the refresh cookie: a refresh would sign that account
         *  back in, so the viewer signs in again, as a signed-out viewer would. Only a 401
         *  leads to a refresh; other errors, such as a missing share, reach the page. */
        if (error.response.status === 401 && getAuthRecoveryState().logoutPending?.() === true) {
          redirectToLoginOnce();
          return Promise.reject(error);
        }
      }

      if (isAuthRedirectInProgress()) {
        return Promise.reject(error);
      }

      if (error.response.status === 401 && !originalRequest._retry) {
        // A 401 from an earlier session is not recovered with the next session's bearer.
        const requestGeneration = originalRequest._authGeneration ?? getAuthGeneration();
        if (getAuthGeneration() !== requestGeneration) {
          return Promise.reject(error);
        }

        const supersedingToken = isRefreshRequest
          ? null
          : getSupersedingToken(getRequestBearerToken(originalRequest));
        if (supersedingToken) {
          setRequestAuthorizationHeader(originalRequest, supersedingToken);
          return axios(originalRequest);
        }

        const hasActiveRecovery = getAuthRecoveryState().refreshPromise != null;
        if (!hasActiveRecovery) {
          console.warn('401 error, refreshing token');
        }
        originalRequest._retry = true;

        let token: string | null;
        try {
          token = await startAuthRecovery(
            // Handle edge case where we get a blank screen if the initial 401 error is from a refresh token request
            isRefreshRequest,
          );
        } catch (refreshError) {
          if (getAuthGeneration() !== requestGeneration) {
            return Promise.reject(error);
          }

          if (classifyRefreshFailure(refreshError) === 'unavailable') {
            dispatchAuthUnavailableEvent();
            return Promise.reject(markAuthSessionUnavailable(error));
          }

          advanceAuthGeneration();
          redirectToLoginOnce();
          return Promise.reject(error);
        }

        if (getAuthGeneration() !== requestGeneration) {
          return Promise.reject(error);
        }

        if (!token) {
          advanceAuthGeneration();
          redirectToLoginOnce();
          return Promise.reject(error);
        }

        // The replay's own result, success or failure, goes to the caller unchanged.
        setRequestAuthorizationHeader(originalRequest, token);
        return axios(originalRequest);
      }

      return Promise.reject(error);
    },
  );
}

export default {
  get: _get,
  getResponse: _getResponse,
  post: _post,
  postMultiPart: _postMultiPart,
  postTTS: _postTTS,
  put: _put,
  delete: _delete,
  deleteWithOptions: _deleteWithOptions,
  patch: _patch,
  authenticatedFetch: _authenticatedFetch,
  refreshToken,
  dispatchTokenUpdatedEvent,
  redirectIfTwoFactorSetupPayload,
  setLogoutPendingCheck,
  classifyRefreshFailure,
  isAuthSessionUnavailableError,
  getAuthGeneration,
  advanceAuthGeneration,
  getAuthSessionIdentity,
  getAuthStorageOwnerUserId,
  setAuthSessionIdentity,
  clearAuthSessionIdentity,
  rejectIfSessionIdentityMismatch,
  isAuthRedirectInProgress,
};
