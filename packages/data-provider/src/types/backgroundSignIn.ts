/** What a user sees of the sign-in stored for runs that act for them. Never carries a token. */
export interface TBackgroundSignInStatus {
  enabled: boolean;
  connected: boolean;
  /** Epoch milliseconds. */
  connectedAt?: number;
  /** When the user must sign in again at the latest, in epoch milliseconds. */
  expiresAt?: number;
}
