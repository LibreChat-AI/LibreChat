/**
 * Records that a logout did not reach the server. The refresh cookie is httpOnly, so only the
 * server can remove it; until it does, a reload or a new tab would sign the account back in. While
 * the mark is set the app treats the browser as signed out and retries the logout once per load.
 * A sign-in that issued new cookies clears it.
 *
 * Storage failures are ignored: without storage the app keeps its default behavior.
 */
const LOGOUT_PENDING_KEY = 'logoutPending';

export const markLogoutPending = (): void => {
  try {
    localStorage.setItem(LOGOUT_PENDING_KEY, 'true');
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

export const isLogoutPending = (): boolean => {
  try {
    return localStorage.getItem(LOGOUT_PENDING_KEY) === 'true';
  } catch {
    return false;
  }
};

/** How long a sign-in waits for a logout retry that is still in flight. */
export const LOGOUT_RETRY_WAIT_MS = 3000;

let retry: Promise<void> | undefined;

/** Records the logout retry in flight, so that a sign-in can wait for it. It must not reject. */
export const trackLogoutRetry = (request: Promise<void>): void => {
  retry = request;
  void request.then(() => {
    if (retry === request) {
      retry = undefined;
    }
  });
};

/**
 * The logout retry clears the session cookies when its response arrives. A sign-in that finished
 * first would lose its new cookies to that response, so a sign-in waits for the retry, up to
 * `timeoutMs`. Returns `undefined` when no retry is in flight, so the caller can continue at once.
 */
export const waitForLogoutRetry = (
  timeoutMs: number = LOGOUT_RETRY_WAIT_MS,
): Promise<void> | undefined => {
  const request = retry;
  if (!request) {
    return undefined;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void request.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
};
