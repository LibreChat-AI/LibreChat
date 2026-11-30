import crypto from 'node:crypto';
import type { ProviderSessionRef } from 'librechat-data-provider';
import type {
  RefreshTokenBridgeDeleteInput,
  RefreshTokenBridgeIdentity,
  RefreshTokenBridgeInput,
  OpenIDLogger,
} from './types';

interface StoredRefreshTokenBridge {
  encryptedNewRefreshToken: string;
  userId: string;
  tenantId?: string;
  openidIssuer?: string;
  version?: string;
  createdAt: Date | string;
  providerSession?: ProviderSessionRef;
}

interface BridgeQuery {
  oldRefreshTokenHash?: string;
  oldRefreshTokenHashes?: string[];
  encryptedNewRefreshToken?: string;
  userId: string;
  tenantId?: string;
  openidIssuer?: string;
  version?: string;
  expiresAt?: Date;
  providerSession?: ProviderSessionRef;
}

/** A resolved recovery bridge, including the provider session it was stored under, if any. */
export interface ResolvedRefreshTokenBridge {
  refreshToken: string;
  providerSession?: ProviderSessionRef;
  /** The bridge row's version, so a caller that later deletes it by version never races a newer
   *  bridge stored for the same old token after this read. */
  version?: string;
}

type IdentityInput = Partial<RefreshTokenBridgeIdentity>;

export interface RefreshTokenFlightKeyInput {
  oldRefreshToken?: string;
  userId?: string;
  tenantId?: string;
  openidIssuer?: string;
}

export interface RefreshTokenBridgeService {
  OPENID_REFRESH_BRIDGE_GRACE_MS: number;
  /**
   * Key of the flight that publishes or recovers the result replacing `oldRefreshToken`. The
   * browser publication and bridge recovery, and the admin's bridged grant, share it. With
   * `signIn`, keys the publication of a sign-in that issued the token instead, which no refresh of
   * that token can join.
   */
  createRefreshTokenBridgeFlightKey: (
    args: RefreshTokenFlightKeyInput & { signIn?: boolean },
  ) => string | null;
  /** Key of the flight that records an admin refresh grant made with `oldRefreshToken`. It is a
   *  separate namespace because a browser can complete the bridge flight of a token that the IdP
   *  has not spent yet (for example the login publication when `OPENID_REUSE_TOKENS` is on). */
  createAdminRefreshGrantFlightKey: (args: RefreshTokenFlightKeyInput) => string | null;
  deleteAllRefreshTokenBridges: (args: {
    userId?: string;
    tenantId?: string;
  }) => Promise<object | null>;
  deleteRefreshTokenBridges: (args: RefreshTokenBridgeDeleteInput) => Promise<object | null>;
  storeRefreshTokenBridge: (args: RefreshTokenBridgeInput) => Promise<string | null>;
  getRefreshTokenBridge: (args: {
    oldRefreshToken?: string;
    userId?: string;
    tenantId?: string;
    openidIssuer?: string;
  }) => Promise<ResolvedRefreshTokenBridge | null>;
  __internals: {
    hashRefreshToken: (refreshToken: string) => string;
    getBridgeTtlMs: () => number;
    resolveBridgeIdentity: (input: IdentityInput) => RefreshTokenBridgeIdentity | null;
  };
}

export interface RefreshTokenBridgeDeps {
  db: {
    upsertRefreshTokenBridge: (data: BridgeQuery) => Promise<StoredRefreshTokenBridge | null>;
    findRefreshTokenBridge: (data: BridgeQuery) => Promise<StoredRefreshTokenBridge | null>;
    deleteRefreshTokenBridges: (data: BridgeQuery) => Promise<object>;
  };
  logger: Pick<OpenIDLogger, 'warn' | 'debug' | 'info'>;
  encrypt: (value: string) => Promise<string>;
  decrypt: (value: string) => Promise<string>;
  math: (value: string | undefined, fallback: number) => number;
  defaultRefreshTokenExpiry: number;
  createIdentity: (data: IdentityInput) => RefreshTokenBridgeIdentity | null;
}

export function createRefreshTokenBridgeService(
  deps: RefreshTokenBridgeDeps,
): RefreshTokenBridgeService {
  const { db, logger, encrypt, decrypt, math, defaultRefreshTokenExpiry, createIdentity } = deps;
  const OPENID_REFRESH_BRIDGE_GRACE_MS = math(
    process.env.OPENID_REFRESH_BRIDGE_GRACE_MS,
    60 * 1000,
  );
  const getBridgeTtlMs = () => math(process.env.REFRESH_TOKEN_EXPIRY, defaultRefreshTokenExpiry);
  const resolveBridgeIdentity = ({ userId, tenantId, openidIssuer }: IdentityInput) =>
    createIdentity({ userId, tenantId, openidIssuer });
  const hashRefreshToken = (refreshToken: string) =>
    crypto.createHash('sha256').update(refreshToken).digest('hex');

  function createRefreshTokenFlightKey(
    namespace: string,
    { oldRefreshToken, userId, tenantId, openidIssuer }: RefreshTokenFlightKeyInput,
  ): string | null {
    const identity = resolveBridgeIdentity({ userId, tenantId, openidIssuer });
    if (!oldRefreshToken || !identity) return null;
    return hashRefreshToken(
      [
        namespace,
        identity.userId,
        identity.tenantId ?? '',
        identity.openidIssuer ?? '',
        hashRefreshToken(oldRefreshToken),
      ].join('\x1f'),
    );
  }

  const createRefreshTokenBridgeFlightKey = ({
    signIn = false,
    ...input
  }: RefreshTokenFlightKeyInput & { signIn?: boolean }) =>
    createRefreshTokenFlightKey(signIn ? 'openid-sign-in' : 'bridge-recovery', input);
  const createAdminRefreshGrantFlightKey = (input: RefreshTokenFlightKeyInput) =>
    createRefreshTokenFlightKey('admin-refresh-grant', input);

  async function storeRefreshTokenBridge({
    oldRefreshToken,
    newRefreshToken,
    userId,
    tenantId,
    openidIssuer,
    ttl,
    providerSession,
  }: RefreshTokenBridgeInput): Promise<string | null> {
    const identity = resolveBridgeIdentity({ userId, tenantId, openidIssuer });
    if (!oldRefreshToken || !newRefreshToken || !identity) {
      logger.warn('[RefreshTokenBridge] Attempted to store bridge with missing required fields');
      return null;
    }
    const oldRefreshTokenHash = hashRefreshToken(oldRefreshToken);
    const bridgeTtl = ttl ?? getBridgeTtlMs();
    const version = crypto.randomUUID();
    await db.upsertRefreshTokenBridge({
      oldRefreshTokenHash,
      encryptedNewRefreshToken: await encrypt(newRefreshToken),
      userId: identity.userId,
      tenantId: identity.tenantId,
      openidIssuer: identity.openidIssuer,
      version,
      expiresAt: new Date(Date.now() + bridgeTtl),
      ...(providerSession ? { providerSession } : {}),
    });
    logger.debug('[RefreshTokenBridge] Stored recovery bridge', {
      tokenHash: oldRefreshTokenHash,
      userId: identity.userId,
      ttl: bridgeTtl,
    });
    return version;
  }

  async function getRefreshTokenBridge({
    oldRefreshToken,
    userId,
    tenantId,
    openidIssuer,
  }: {
    oldRefreshToken?: string;
    userId?: string;
    tenantId?: string;
    openidIssuer?: string;
  }): Promise<ResolvedRefreshTokenBridge | null> {
    const identity = resolveBridgeIdentity({ userId, tenantId, openidIssuer });
    if (!oldRefreshToken || !identity) return null;
    const oldRefreshTokenHash = hashRefreshToken(oldRefreshToken);
    const bridge = await db.findRefreshTokenBridge({
      oldRefreshTokenHash,
      userId: identity.userId,
      tenantId: identity.tenantId,
    });
    if (!bridge) return null;
    const bridgeIdentity = resolveBridgeIdentity({
      userId: bridge.userId,
      tenantId: bridge.tenantId,
      openidIssuer: bridge.openidIssuer,
    });
    if (!bridgeIdentity || bridgeIdentity.openidIssuer !== identity.openidIssuer) {
      logger.warn('[RefreshTokenBridge] Bridge lookup failed: issuer mismatch', {
        tokenHash: oldRefreshTokenHash,
      });
      return null;
    }
    logger.info('[RefreshTokenBridge] Successfully resolved recovery bridge', {
      tokenHash: oldRefreshTokenHash,
      userId: identity.userId,
      age: Date.now() - new Date(bridge.createdAt).getTime(),
    });
    return {
      refreshToken: await decrypt(bridge.encryptedNewRefreshToken),
      providerSession: bridge.providerSession,
      version: bridge.version,
    };
  }

  async function deleteRefreshTokenBridges({
    refreshTokens,
    userId,
    tenantId,
    version,
  }: RefreshTokenBridgeDeleteInput): Promise<object | null> {
    const identity = resolveBridgeIdentity({ userId, tenantId });
    const tokens = [...new Set<string>((refreshTokens ?? []).filter(Boolean))];
    if (!identity || tokens.length === 0) return null;
    return db.deleteRefreshTokenBridges({
      oldRefreshTokenHashes: tokens.map(hashRefreshToken),
      userId: identity.userId,
      tenantId: identity.tenantId,
      version,
    });
  }

  async function deleteAllRefreshTokenBridges({
    userId,
    tenantId,
  }: {
    userId?: string;
    tenantId?: string;
  }): Promise<object | null> {
    const identity = resolveBridgeIdentity({ userId, tenantId });
    if (!identity) return null;
    return db.deleteRefreshTokenBridges({ userId: identity.userId, tenantId: identity.tenantId });
  }

  return {
    OPENID_REFRESH_BRIDGE_GRACE_MS,
    createRefreshTokenBridgeFlightKey,
    createAdminRefreshGrantFlightKey,
    deleteAllRefreshTokenBridges,
    deleteRefreshTokenBridges,
    storeRefreshTokenBridge,
    getRefreshTokenBridge,
    __internals: { hashRefreshToken, getBridgeTtlMs, resolveBridgeIdentity },
  };
}
