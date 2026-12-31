import { OpenIDReauthRequiredError } from '~/utils/oidc';

export const BACKGROUND_SIGN_IN_REQUIRED_CODE = 'background_sign_in_required';
export const BACKGROUND_SIGN_IN_UNAVAILABLE_CODE = 'background_sign_in_unavailable';

export type BackgroundSignInRequiredReason =
  | 'missing'
  | 'expired'
  | 'idle'
  | 'refused'
  | 'unreadable'
  | 'identity_mismatch'
  | 'permission_lost'
  /** The run's channel no longer lets it carry one. Signing in again does not change that. */
  | 'not_eligible';

/** What a run that keeps only the text of its error ends with. */
export const BACKGROUND_SIGN_IN_REQUIRED_MESSAGE = 'Sign in again to let this run act for you';

/** The run needs the user's sign-in and has none it may use. Only the user can fix it. */
export class BackgroundSignInRequiredError extends OpenIDReauthRequiredError {
  readonly code: typeof BACKGROUND_SIGN_IN_REQUIRED_CODE = BACKGROUND_SIGN_IN_REQUIRED_CODE;

  constructor(readonly reason: BackgroundSignInRequiredReason) {
    super(BACKGROUND_SIGN_IN_REQUIRED_MESSAGE);
    this.name = 'BackgroundSignInRequiredError';
  }
}

export type BackgroundSignInErrorCode =
  | 'disabled'
  | 'forbidden'
  | 'flow_invalid'
  | 'identity_mismatch'
  | 'offline_access_unavailable'
  | 'unavailable';

const STATUS: Record<BackgroundSignInErrorCode, number> = {
  disabled: 404,
  forbidden: 403,
  flow_invalid: 400,
  identity_mismatch: 403,
  offline_access_unavailable: 502,
  unavailable: 503,
};

/** Carries no cause: a provider's or the store's own error can quote a credential. */
export class BackgroundSignInError extends Error {
  readonly statusCode: number;

  constructor(readonly code: BackgroundSignInErrorCode) {
    super(`Background sign-in failed: ${code}`);
    this.name = 'BackgroundSignInError';
    this.statusCode = STATUS[code];
  }
}

/** The identity provider definitely refused the refresh token, as opposed to not answering. */
export class BackgroundSignInRefusedError extends Error {
  constructor() {
    super('The identity provider refused the stored sign-in');
    this.name = 'BackgroundSignInRefusedError';
  }
}

export const BACKGROUND_SIGN_IN_UNAVAILABLE_MESSAGE =
  'The stored sign-in is temporarily unavailable';

/** The sign-in could not be read or renewed for now. What went wrong is only in the log. */
export class BackgroundSignInUnavailableError extends Error {
  readonly statusCode = 503 as const;
  readonly retryable = true as const;
  readonly code: typeof BACKGROUND_SIGN_IN_UNAVAILABLE_CODE = BACKGROUND_SIGN_IN_UNAVAILABLE_CODE;

  constructor() {
    super(BACKGROUND_SIGN_IN_UNAVAILABLE_MESSAGE);
    this.name = 'BackgroundSignInUnavailableError';
  }
}
