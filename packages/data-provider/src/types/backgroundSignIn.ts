import type { BackgroundSignInRun } from '../config';

/** What a user sees of the sign-in stored for runs that act for them. Never carries a token. */
export interface TBackgroundSignInStatus {
  enabled: boolean;
  connected: boolean;
  /** The kinds of run that use it here. Present when this user can store one. */
  runs?: readonly BackgroundSignInRun[];
  /** Epoch milliseconds. */
  connectedAt?: number;
  /** When the user must sign in again at the latest, in epoch milliseconds. */
  expiresAt?: number;
}
