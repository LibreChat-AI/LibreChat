/**
 * Records that a logout did not reach the server. The refresh cookie is httpOnly, so only the
 * server can remove it; until it does, a reload or a new tab would sign the account back in. While
 * the mark is set the app treats the browser as signed out and retries the logout once per load.
 * Every sign-in start clears it, so it can never block or end the session that sign-in creates.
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
