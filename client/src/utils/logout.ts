import { apiBaseUrl, getClientLimit, readSessionHint } from 'librechat-data-provider';

/** Only a completed provider sign-in changes this marker. Silent refresh renews the hint. */
export const providerSignIn = () => /(?:^|;\s*)provider_sign_in=([^;]+)/.exec(document.cookie)?.[1];

/** A completed logout ends retries, but the next sign-in still needs to be deliberate. */
const manualKey = () => `manualSignIn:${apiBaseUrl()}`;

/** Only deliberate sign-out should affect later visits. Retry also uses the pending marker. */
export function requireManualSignIn(): void {
  try {
    localStorage.setItem(manualKey(), providerSignIn() ?? '');
  } catch {
    /* Storage is unavailable. */
  }
}

export function requiresManualSignIn(): boolean {
  try {
    return localStorage.getItem(manualKey()) !== null;
  } catch {
    return false;
  }
}

/** Provider sign-ins return through refresh. A renewal of the old session must not undo logout. */
export function resumeAutoSignIn(explicit: boolean): void {
  try {
    const previous = localStorage.getItem(manualKey());
    if (previous === null) {
      return;
    }
    const provider = providerSignIn();
    if (explicit || (provider && provider !== previous)) {
      localStorage.removeItem(manualKey());
    }
  } catch {
    /* Storage is unavailable. */
  }
}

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

export const clearLogoutPending = (hint?: string): void => {
  try {
    if (hint !== undefined && localStorage.getItem(LOGOUT_PENDING_KEY) !== hint) {
      return;
    }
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

/** Names the lock a tab holds while its logout retry is in flight, and the channel that ends one. */
const LOGOUT_RETRY = 'logoutRetry';

/** The browser's locks, which a page without a secure context does not have. */
const getLocks = (): LockManager | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.locks;

const openRetryChannel = (): BroadcastChannel | undefined => {
  try {
    return typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(LOGOUT_RETRY);
  } catch {
    return undefined;
  }
};

/**
 * Makes a retry in this tab visible to the others: they can wait for the lock, which any number of
 * retries share, and one that waited long enough can abort it. The retry itself never waits.
 */
const shareRetry = (done: Promise<void>, controller: AbortController): void => {
  void getLocks()
    ?.request(LOGOUT_RETRY, { mode: 'shared' }, () => done)
    .catch(() => undefined);
  const channel = openRetryChannel();
  channel?.addEventListener('message', () => controller.abort());
  void done.then(() => channel?.close());
};

/** Aborts the retries of the other tabs. A channel never delivers a message to itself. */
const abortOtherRetries = (): void => {
  const channel = openRetryChannel();
  channel?.postMessage('abort');
  channel?.close();
};

let retry: { done: Promise<void>; controller: AbortController } | undefined;

/** Sign-ins wait for the original logout just as they wait for a retry. */
export function trackLogout(controller: AbortController, response: Promise<unknown>): void {
  const done = response.then(
    () => undefined,
    () => undefined,
  );
  const entry = { done, controller };
  retry = entry;
  shareRetry(done, controller);
  void done.then(() => {
    if (retry === entry) {
      retry = undefined;
    }
  });
}

/**
 * Sends the logout again and settles the mark from the answer. The retry carries no bearer, so a
 * current server answers 401 after its logout route has cleared the session cookies. The retry
 * therefore ends the session in the browser; the refresh session on the server stays until it
 * expires. A 401 clears the mark only when the session hint is gone after the response, because a
 * server without that clear answers 401 and leaves the cookies. A 2xx, which a request with a
 * bearer can get, also clears the mark. An aborted retry keeps the mark.
 */
export const retryLogout = (request: (signal: AbortSignal) => Promise<unknown>): void => {
  const controller = new AbortController();
  const hint = currentHint();
  /** A failure while settling keeps the mark; `done` must still resolve, or every later sign-in
   * would wait the full time and the failure would surface as an unhandled rejection. */
  const settle = (answer: () => void): void => {
    try {
      answer();
    } catch {
      /* The mark stays. */
    }
  };
  const done = request(controller.signal).then(
    () =>
      settle(() => {
        if (!controller.signal.aborted) {
          clearLogoutPending(hint);
        }
      }),
    (error?: { response?: { status?: number } }) =>
      settle(() => {
        if (controller.signal.aborted || error?.response?.status !== 401) {
          return;
        }
        if (currentHint() === '') {
          clearLogoutPending(hint);
        }
      }),
  );
  trackLogout(controller, done);
};

/**
 * The logout retry clears the session cookies when its response arrives. A sign-in that finished
 * first would lose its new cookies to that response, so a sign-in waits for the retry, up to
 * `timeoutMs`, and then aborts it so that a late response is discarded. The cookies belong to the
 * browser, so the same holds for a retry in another tab, which is why the wait also takes the lock
 * every retry holds: after an abort in another tab it lasts until that tab let go of the lock, or
 * `timeoutMs` more. Without locks only this tab's retry is known, and the result is `undefined`
 * when there is none, so the caller can continue at once.
 */
export const waitForLogoutRetry = (
  timeoutMs: number = getClientLimit('logoutRetryMs'),
): Promise<void> | undefined => {
  const entry = retry;
  const locks = getLocks();
  if (!entry && !locks) {
    return undefined;
  }
  return new Promise((resolve) => {
    const queued = new AbortController();
    let timer = setTimeout(() => {
      entry?.controller.abort();
      if (!locks) {
        resolve();
        return;
      }
      /** Another tab acts on the message in its own time, and its answer can still arrive until
       * then. Its lock is free once it did; a tab that never reacts holds it this long at most. */
      abortOtherRetries();
      timer = setTimeout(() => {
        queued.abort();
        resolve();
      }, timeoutMs);
    }, timeoutMs);
    const others = locks
      ?.request(LOGOUT_RETRY, { signal: queued.signal }, () => undefined)
      .catch(() => undefined);
    void Promise.all([entry?.done, others]).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
};
