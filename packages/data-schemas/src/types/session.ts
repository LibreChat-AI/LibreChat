import type { ProviderSessionRef } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

export interface ReplacedRefreshToken {
  hash: string;
  rotatedAt: Date;
}

/** How a session's credential was issued, matching the repo's login strategies
 *  (`api/strategies`): the OAuth2/OIDC social strategies share `'social'`. */
export type AuthMethod = 'local' | 'ldap' | 'saml' | 'openid' | 'social' | 'passkey';

export interface ISession extends Document {
  refreshTokenHash: string;
  previousRefreshTokens?: ReplacedRefreshToken[];
  expiration: Date;
  user: Types.ObjectId;
  tenantId?: string;
  /** Provider session this credential is bound to, so renewal and recovery can authorize it. */
  providerSession?: ProviderSessionRef;
  authMethod?: AuthMethod;
}

export interface CreateSessionOptions {
  expiration?: Date;
  /** Duration in milliseconds for session expiry. Default: 7 days */
  expiresIn?: number;
  providerSession?: ProviderSessionRef;
  authMethod?: AuthMethod;
}

export interface UpsertSessionOptions {
  expiration: Date;
  tenantId?: string;
  providerSession?: ProviderSessionRef;
  authMethod?: AuthMethod;
}

export interface SessionSearchParams {
  refreshToken?: string;
  userId?: string;
  sessionId?: string | { sessionId: string };
}

export interface SessionQueryOptions {
  lean?: boolean;
  /**
   * Also match a refresh token that a rotation replaced at most this many milliseconds ago. Tabs
   * share one refresh cookie, so a refresh can carry a token another tab's refresh just replaced.
   */
  graceMs?: number;
}

export interface DeleteSessionParams {
  refreshToken?: string;
  sessionId?: string;
}

export interface DeleteAllSessionsOptions {
  excludeCurrentSession?: boolean;
  currentSessionId?: string;
}

export interface SessionResult {
  session: Partial<ISession>;
  refreshToken: string;
}

export interface SignPayloadParams {
  payload: Record<string, unknown>;
  secret?: string;
  expirationTime: number;
}
