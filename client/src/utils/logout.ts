import { readSessionHint } from 'librechat-data-provider';

/**
 * Records that a logout did not reach the server. The refresh cookie is httpOnly, so only the
 * server can remove it; until it does, a reload or a new tab would sign the account back in. While
 * the mark is set the app treats the browser as signed out and retries the logout once per load.
 *
 * The mark holds the readable session hint the browser had when the logout failed. Every sign-in
 * sets a new hint, so a different hint means a later sign-in replaced that session (a social,
 * OpenID or passkey sign-in, or a sign-in in another tab), and the mark no longer applies. A
 * password sign-in clears the mark itself once the server issued new cookies.
 *
 * Storage failures are ignored: without storage the app keeps its default behavior.
 */
const LOGOUT_PENDING_KEY = 'logoutPending';

/** The current session hint, or an empty string when the browser holds none. */
const currentHint = (): string => readSessionHint(document.cookie) ?? '';

export const markLogoutPending = (): void => {
  try {
    localStorage.setItem(LOGOUT_PENDING_KEY, currentHint());
  } catch {
    /* Storage is unavailable. */
  }
};

export const clearLogoutPending = (): void => {
  try {
    localStorage.removeItem(LOGOUT_PENDING_KEY);
  } catch {
    /* Storage is unavailable. */
  }
};

/**
 * Whether a failed logout still holds this browser's session. Clears the mark when the session
 * hint changed since the logout failed, because a later sign-in then owns the cookies.
 */
export const isLogoutPending = (): boolean => {
  try {
    const hint = localStorage.getItem(LOGOUT_PENDING_KEY);
    if (hint === null) {
      return false;
    }
    if (hint !== currentHint()) {
      localStorage.removeItem(LOGOUT_PENDING_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

/** How long a sign-in waits for a logout retry that is still in flight. */
export const LOGOUT_RETRY_WAIT_MS = 3000;

let retry: { done: Promise<void>; controller: AbortController } | undefined;

/**
 * Sends the logout again and settles the mark from the answer. A success clears it. A 401 clears
 * it only when the session hint is gone after the response: the logout route clears the cookies
 * before it authenticates, but a server without that clear answers 401 and leaves them. An
 * aborted retry keeps the mark.
 */
export const retryLogout = (request: (signal: AbortSignal) => Promise<unknown>): void => {
  const controller = new AbortController();
  const done = request(controller.signal).then(
    () => {
      if (!controller.signal.aborted) {
        clearLogoutPending();
      }
    },
    (error?: { response?: { status?: number } }) => {
      if (controller.signal.aborted || error?.response?.status !== 401) {
        return;
      }
      if (currentHint() === '') {
        clearLogoutPending();
      }
    },
  );
  const entry = { done, controller };
  retry = entry;
  void done.then(() => {
    if (retry === entry) {
      retry = undefined;
    }
  });
};

/**
 * The logout retry clears the session cookies when its response arrives. A sign-in that finished
 * first would lose its new cookies to that response, so a sign-in waits for the retry, up to
 * `timeoutMs`, and then aborts it so that a late response is discarded. Returns `undefined` when
 * no retry is in flight, so the caller can continue at once.
 */
export const waitForLogoutRetry = (
  timeoutMs: number = LOGOUT_RETRY_WAIT_MS,
): Promise<void> | undefined => {
  const entry = retry;
  if (!entry) {
    return undefined;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      entry.controller.abort();
      resolve();
    }, timeoutMs);
    void entry.done.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
};
