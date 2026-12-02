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
  authMethod?: AuthMethod;
}

export interface SessionRecord {
  _id: string;
  user: string;
  refreshTokenHash: string;
  previousRefreshTokens?: ReplacedRefreshToken[];
  expiration: Date;
  tenantId?: string;
  authMethod?: AuthMethod;
}

export interface CreateSessionOptions {
  expiration?: Date;
  /** Duration in milliseconds for session expiry. Default: 7 days */
  expiresIn?: number;
  authMethod?: AuthMethod;
}

export interface UpsertSessionOptions {
  expiration: Date;
  tenantId?: string;
  authMethod?: AuthMethod;
}

export interface SessionSearchParams {
  refreshToken?: string;
  userId?: string;
  sessionId?: string | { sessionId: string };
}

export interface SessionQueryOptions {
  /** Compatibility option; results are always plain records. */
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
  session: SessionRecord;
  refreshToken: string;
}

export interface SignPayloadParams {
  payload: Record<string, unknown>;
  secret?: string;
  expirationTime: number;
}
