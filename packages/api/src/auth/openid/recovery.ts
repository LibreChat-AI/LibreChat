import type { ProviderSessionRef } from 'librechat-data-provider';
import type {
  AuthIdentityContext,
  LeaseAssertion,
  LeaseContext,
  OpenIDClaims,
  OpenIDLogger,
  OpenIDPublicationGeneration,
  OpenIDRefreshResolution,
  OpenIDRequest,
  OpenIDResponse,
  OpenIDTokenSet,
  OpenIDUser,
  RefreshFlightAcquireResult,
  RefreshFlightRecord,
  RefreshTokenBridgeDeleteInput,
  RefreshTokenBridgeIdentity,
  RefreshTokenBridgeInput,
  SharedOpenIDRefreshResult,
  TokenPreference,
} from './types';
import type { ProviderSessionAuthorizer, ProviderSessionClaims } from './providerSession';
import type { TokenResult } from './flight';
import {
  createOpenIDSessionRetiredError,
  createOpenIDRefreshOwnershipError,
  createOpenIDSessionEndedError,
  isOpenIDRefreshOwnershipError,
  isOpenIDSessionEndedError,
  reloadOpenIDSessionIfPersisted,
  toOpenIDLogArgument,
} from './errors';
import {
  ProviderSessionUnavailableError,
  extractProviderSessionRef,
  isProviderSessionUnavailableError,
  isSameProviderSessionRef,
  providerSessionCredentialExpiry,
} from './providerSession';
import { isOpenIDSessionRetired } from './reuseCredential';
import { isOpenIdEmailVerified } from '../openid';

type FindUser = (...args: Array<string | object | undefined>) => Promise<OpenIDUser | null>;

interface FindOpenIDUserArgs {
  findUser: FindUser;
  email: string;
  emailVerified: boolean;
  openidId: string;
  openidIssuer?: string;
  idOnTheSource?: string;
  strategyName: string;
}

interface RefreshOpenIDUserArgs {
  req: OpenIDRequest;
  res?: OpenIDResponse;
  user: OpenIDUser;
  refreshToken: string;
  browserRefreshToken?: string;
  strategyName: string;
  assertLeaseOwned?: LeaseAssertion;
  deferPublication?: boolean;
  /** The provider session bound to this credential; never sourced from request body/query. */
  providerSession?: ProviderSessionRef | null;
}

interface BridgeUser extends OpenIDUser {
  _id: string | number | { toString(): string };
}

interface ResolveOpenIDRefreshInput {
  tokenset: OpenIDTokenSet | null;
  strategyName: string;
}

type SeedRefreshSessionInput = Omit<
  RefreshOpenIDUserArgs,
  'strategyName' | 'assertLeaseOwned' | 'deferPublication'
>;

interface RecoverOpenIDRefreshBridgeInput {
  req: OpenIDRequest;
  res: OpenIDResponse;
  refreshToken: string;
  bridgedRefreshToken: string;
  bridgeUser: BridgeUser;
  /** The provider session recorded on the bridge being recovered, if any. */
  bridgeProviderSession?: ProviderSessionRef | null;
  /** The provider session from the verified `openid_user_id` marker, if any. */
  markerProviderSession?: ProviderSessionRef | null;
}

interface RevokeOpenIDRefreshTokenChainInput {
  req: OpenIDRequest;
  user: OpenIDUser;
  identityContext: AuthIdentityContext;
  refreshTokens: string[];
  publicationKeys?: string[];
  ttl: number;
}

interface SendOpenIDAuthResponseInput {
  tokenset: OpenIDTokenSet;
  user: BridgeUser;
  /**
   * The refresh token this publication replaces. Concurrent refreshes of one token share the
   * publication keyed on it. A sign-in replaces none and omits it: keyed on the token it issued,
   * that publication would be joined by the first refresh of the token, which would then answer
   * with the sign-in tokens and drop the grant it had already spent.
   */
  existingRefreshToken?: string;
  openidSubject?: string;
  openidIssuer?: string;
  predecessorIdentity?: RefreshTokenBridgeIdentity;
  predecessorAccessToken?: string;
  rejectedRefreshTokens?: string[];
  req: OpenIDRequest;
  res: OpenIDResponse;
  assertLeaseOwned?: LeaseAssertion;
  publicationGeneration?: OpenIDPublicationGeneration;
  commitPublication?: (
    appAuthToken: string,
    publishedTokenset: OpenIDTokenSet,
    metadata: {
      predecessorAccessToken?: string;
      acceptedIdentity: AuthIdentityContext;
      providerSession?: ProviderSessionRef;
    },
  ) => Promise<void>;
  preparePublication?: boolean;
  /**
   * A fresh authorization-code login supersedes whatever token set the Express session still
   * holds from an earlier authentication. The advanced-session comparison exists for refresh
   * races and must not republish that stale set in place of the tokens the IdP just issued.
   */
  discardSessionTokens?: boolean;
  /** Overrides the ref derived from `tokenset`/claims; set by a caller that already verified it
   *  against a bridge or marker. `null` forces the legacy (unbound) path. */
  providerSession?: ProviderSessionRef | null;
}

export interface OpenIDRefreshRecoveryService {
  recoverOpenIDRefreshBridge: (
    input: RecoverOpenIDRefreshBridgeInput,
  ) => Promise<SharedOpenIDRefreshResult>;
  refreshOpenIDUser: (input: RefreshOpenIDUserArgs) => Promise<OpenIDRefreshResolution>;
  resolveOpenIDRefreshResult: (
    input: ResolveOpenIDRefreshInput,
  ) => Promise<OpenIDRefreshResolution>;
  sendOpenIDAuthResponse: (input: SendOpenIDAuthResponseInput) => Promise<string | undefined>;
  revokeOpenIDRefreshTokenChain: (input: RevokeOpenIDRefreshTokenChainInput) => Promise<string[]>;
  __internals: {
    getTokenClaims: (tokenset: OpenIDTokenSet) => OpenIDClaims;
    seedRefreshSession: (input: SeedRefreshSessionInput) => AuthIdentityContext;
  };
}

export interface OpenIDRefreshRecoveryDeps {
  jwt: { decode: (token: string) => OpenIDClaims | string | null };
  cookies: { parse: (header: string) => Record<string, string> };
  /** Verifies the signed identity cookie that dates a session. */
  getJwtRefreshSecret: () => string | undefined;
  logger: Pick<OpenIDLogger, 'debug' | 'warn'>;
  findOpenIDUser: (args: FindOpenIDUserArgs) => Promise<{
    user?: OpenIDUser | null;
    error?: string | null;
    migration?: boolean;
    needsEmailBinding?: boolean;
  }>;
  findUser: FindUser;
  getOpenIdConfig: () => object;
  getOpenIdEmail: (claims: OpenIDClaims) => string;
  getOpenIdIssuer: (claims: OpenIDClaims, config: object) => string | undefined;
  createAuthIdentityContext: (args: {
    user?: OpenIDUser;
    requestUser?: OpenIDUser;
  }) => AuthIdentityContext;
  refreshOpenIDSession: (
    req: OpenIDRequest,
    res: OpenIDResponse | undefined,
    user: OpenIDUser,
    preference: TokenPreference,
    identity: AuthIdentityContext,
    options: {
      forceRefresh: boolean;
      assertLeaseOwned?: LeaseAssertion;
      deferPublication?: boolean;
    },
  ) => Promise<OpenIDTokenSet | null>;
  storeOpenIDSession: (
    userId: string,
    refreshToken: string,
    tenantId?: string,
    previousRefreshToken?: string,
    options?: { providerSession?: ProviderSessionRef },
  ) => Promise<void>;
  setOpenIDAuthTokens: (
    tokens: OpenIDTokenSet,
    req: OpenIDRequest,
    res: OpenIDResponse,
    identity: {
      userId: string;
      existingRefreshToken?: string;
      tenantId?: string;
      openidSubject?: string;
      openidIssuer?: string;
      providerSession?: ProviderSessionRef;
    },
  ) => string | undefined;
  getOpenIDAppAuthToken: (tokens: OpenIDTokenSet, sessionIdToken?: string) => string | undefined;
  clearOpenIDAuthTokens: (
    req: OpenIDRequest,
    res: OpenIDResponse,
    userId: string,
    tenantId?: string,
  ) => void;
  deleteOpenIDSession: (refreshToken: string) => Promise<object | null>;
  createRefreshTokenBridgeFlightKey: (args: {
    oldRefreshToken: string;
    userId: string;
    tenantId?: string;
    openidIssuer?: string;
    signIn?: boolean;
  }) => string | null;
  createOpenIDRefreshFlightKey: (args: {
    req: OpenIDRequest;
    user: OpenIDUser;
    refreshToken: string;
    identityContext: AuthIdentityContext;
  }) => string | null;
  storeRefreshTokenBridge: (args: RefreshTokenBridgeInput) => Promise<string | null>;
  deleteRefreshTokenBridges: (args: RefreshTokenBridgeDeleteInput) => Promise<object | null>;
  acquireOpenIDRefreshFlight: (args: { key: string }) => Promise<RefreshFlightAcquireResult>;
  completeOpenIDRefreshFlight: (args: {
    key: string;
    ownerId: string;
    tokens: SharedOpenIDRefreshResult;
    onWriteStart?: () => void;
  }) => Promise<RefreshFlightRecord | null>;
  failOpenIDRefreshFlight: (args: {
    key: string;
    ownerId: string;
    error: Error;
  }) => Promise<RefreshFlightRecord | null>;
  waitForOpenIDRefreshFlight: (args: { key: string }) => Promise<SharedOpenIDRefreshResult | null>;
  assertOpenIDRefreshFlightAvailable: (args: {
    key: string;
    ownerId: string;
  }) => Promise<RefreshFlightRecord | boolean>;
  assertOpenIDRefreshSessionGenerationAvailable: (args: {
    key?: string | null;
    ownerId?: string;
  }) => Promise<RefreshFlightRecord | boolean>;
  revokeOpenIDRefreshFlights: (args: {
    keys: Array<string | null>;
    ttl: number;
  }) => Promise<Array<TokenResult | null>>;
  withOpenIDRefreshFlightLease: <T>(args: {
    key: string;
    ownerId: string;
    operation: (context: LeaseContext) => Promise<T>;
  }) => Promise<T>;
  bridgeGraceMs: number;
  /** The refresh-token lifetime backing a provider-session grant, evaluated per call; the
   *  caller owns `REFRESH_TOKEN_EXPIRY` and its default. */
  getRefreshTokenExpiryMs: () => number;
  providerSessionAuthorizer: ProviderSessionAuthorizer;
  /** `{issuer, clientId}` for the configured OpenID provider, or `null` when none is configured. */
  getProviderSessionClient: () => { issuer: string; clientId: string } | null;
}

export function createOpenIDRefreshRecoveryService(
  deps: OpenIDRefreshRecoveryDeps,
): OpenIDRefreshRecoveryService {
  const {
    jwt,
    cookies,
    getJwtRefreshSecret,
    logger,
    findOpenIDUser,
    findUser,
    getOpenIdConfig,
    getOpenIdEmail,
    getOpenIdIssuer,
    createAuthIdentityContext,
    refreshOpenIDSession,
    storeOpenIDSession,
    setOpenIDAuthTokens,
    getOpenIDAppAuthToken,
    clearOpenIDAuthTokens,
    deleteOpenIDSession,
    createRefreshTokenBridgeFlightKey,
    createOpenIDRefreshFlightKey,
    storeRefreshTokenBridge,
    deleteRefreshTokenBridges,
    acquireOpenIDRefreshFlight,
    completeOpenIDRefreshFlight,
    failOpenIDRefreshFlight,
    waitForOpenIDRefreshFlight,
    assertOpenIDRefreshFlightAvailable,
    assertOpenIDRefreshSessionGenerationAvailable,
    revokeOpenIDRefreshFlights,
    withOpenIDRefreshFlightLease,
    bridgeGraceMs,
    getRefreshTokenExpiryMs,
    providerSessionAuthorizer,
    getProviderSessionClient,
  } = deps;

  /** Derives the ref from verified claims when a raw IdP tokenset (e.g. a fresh login) has not
   *  already had one merged onto it. */
  function deriveProviderSessionFromClaims(ts: OpenIDTokenSet): ProviderSessionRef | null {
    const client = getProviderSessionClient();
    if (!client) return null;
    let claims: OpenIDClaims | undefined;
    try {
      claims = typeof ts.claims === 'function' ? ts.claims() : ts.__identityClaims;
    } catch {
      return null;
    }
    return extractProviderSessionRef(claims as ProviderSessionClaims | undefined, {
      issuer: client.issuer,
      clientId: client.clientId,
    });
  }

  function providerSessionExpiry(): Date {
    return providerSessionCredentialExpiry(new Date(), getRefreshTokenExpiryMs());
  }

  const MAX_LOGOUT_REFRESH_CHAIN_DEPTH = 16;
  const MAX_LOGOUT_REFRESH_TARGETS = 128;

  async function revokeOpenIDRefreshTokenChain({
    req,
    user,
    identityContext,
    refreshTokens,
    publicationKeys = [],
    ttl,
  }: RevokeOpenIDRefreshTokenChainInput): Promise<string[]> {
    const userId = identityContext.appUserId;
    if (!userId) {
      throw new Error('OpenID logout identity is unavailable');
    }
    const identityKey = (identity: AuthIdentityContext): string =>
      [
        identity.appUserId ?? '',
        identity.tenantId ?? '',
        identity.openidIssuer ?? '',
        identity.openidSubject ?? '',
      ].join('\x1f');
    const discovered = new Set(refreshTokens.filter(Boolean));
    const scheduled = new Set<string>();
    let frontier = [...discovered].map((refreshToken) => ({
      refreshToken,
      identity: identityContext,
    }));
    for (const target of frontier) {
      scheduled.add(`${target.refreshToken}\x1e${identityKey(target.identity)}`);
    }
    let directPublicationKeys = [...new Set(publicationKeys.filter(Boolean))];

    for (let depth = 0; frontier.length > 0 || directPublicationKeys.length > 0; depth++) {
      if (depth >= MAX_LOGOUT_REFRESH_CHAIN_DEPTH) {
        throw new Error('OpenID logout refresh chain exceeded the safety limit');
      }
      const keys = [
        ...directPublicationKeys,
        ...frontier.flatMap(({ refreshToken, identity }) => {
          const publication = {
            oldRefreshToken: refreshToken,
            userId: identity.appUserId ?? userId,
            tenantId: identity.tenantId,
            openidIssuer: identity.openidIssuer,
          };
          /** A sign-in publishes under its own key, which a session may still name. */
          return [
            createOpenIDRefreshFlightKey({ req, user, refreshToken, identityContext: identity }),
            createRefreshTokenBridgeFlightKey(publication),
            createRefreshTokenBridgeFlightKey({ ...publication, signIn: true }),
          ];
        }),
      ];
      directPublicationKeys = [];
      const revoked = await revokeOpenIDRefreshFlights({ keys, ttl });
      const inheritedIdentities = frontier.map(({ identity }) => identity);
      const acceptedIdentities = revoked.flatMap((result) => {
        if (result?.acceptedIdentity) return [result.acceptedIdentity];
        const claims = result?.__identityClaims;
        if (!claims?.sub) return [];
        return [
          {
            ...identityContext,
            openidSubject: claims.sub,
            openidIssuer: result?.openidIssuer ?? claims.iss ?? identityContext.openidIssuer,
          },
        ];
      });
      const identities = [...inheritedIdentities, ...acceptedIdentities].filter(
        (identity, index, all) =>
          all.findIndex((candidate) => identityKey(candidate) === identityKey(identity)) === index,
      );
      const successors = revoked.flatMap((result) =>
        [result?.refresh_token, result?.tokenset?.refresh_token].filter((token): token is string =>
          Boolean(token),
        ),
      );
      frontier = successors.flatMap((refreshToken) => {
        discovered.add(refreshToken);
        return identities.flatMap((identity) => {
          const targetKey = `${refreshToken}\x1e${identityKey(identity)}`;
          if (scheduled.has(targetKey)) return [];
          if (scheduled.size >= MAX_LOGOUT_REFRESH_TARGETS) {
            throw new Error('OpenID logout refresh chain exceeded the target safety limit');
          }
          scheduled.add(targetKey);
          return [{ refreshToken, identity }];
        });
      });
    }

    return [...discovered];
  }

  function getTokenClaims(tokenset: OpenIDTokenSet): OpenIDClaims {
    if (typeof tokenset?.claims === 'function') {
      return tokenset.claims();
    }
    if (tokenset.__identityClaims?.sub) {
      return tokenset.__identityClaims;
    }
    const identityToken = tokenset.id_token ?? tokenset.__identityIdToken;
    const decoded = identityToken ? jwt.decode(identityToken) : null;
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('OpenID refresh returned no usable identity claims');
    }
    return decoded as OpenIDClaims;
  }

  async function resolveOpenIDRefreshResult({
    tokenset,
    strategyName,
  }: ResolveOpenIDRefreshInput): Promise<OpenIDRefreshResolution> {
    if (!tokenset?.access_token) {
      throw new Error('OpenID refresh returned no access token');
    }
    const claims = getTokenClaims(tokenset);
    const openIdConfig = getOpenIdConfig();
    const openidIssuer = getOpenIdIssuer(claims, openIdConfig);
    const email = getOpenIdEmail(claims);
    const { user, error, migration, needsEmailBinding } = await findOpenIDUser({
      findUser,
      email,
      emailVerified: isOpenIdEmailVerified(email, claims),
      openidId: claims.sub,
      openidIssuer,
      idOnTheSource: claims.oid,
      strategyName,
    });

    logger.debug(
      `[refreshController] findOpenIDUser result: user=${user?.email ?? 'null'}, error=${error ?? 'null'}, migration=${migration}, userOpenidId=${user?.openidId ?? 'null'}, claimsSub=${claims.sub}`,
    );
    return { tokenset, claims, openidIssuer, user, error, migration, needsEmailBinding };
  }

  function seedRefreshSession({
    req,
    user,
    refreshToken,
    browserRefreshToken,
    providerSession,
  }: SeedRefreshSessionInput): AuthIdentityContext {
    if (!req.session) {
      throw new Error('OpenID refresh requires an Express session');
    }
    const identity = createAuthIdentityContext({ user, requestUser: req.user });
    const boundProviderSession =
      providerSession ?? req.session.openidTokens?.providerSession ?? null;
    req.session.openidTokens = {
      ...(req.session.openidTokens ?? {}),
      refreshToken,
      browserRefreshToken: browserRefreshToken || refreshToken,
      appUserId: identity.appUserId,
      openidSubject: identity.openidSubject,
      ...(identity.tenantId ? { tenantId: identity.tenantId } : {}),
      ...(identity.openidIssuer ? { openidIssuer: identity.openidIssuer } : {}),
      ...(boundProviderSession ? { providerSession: boundProviderSession } : {}),
    };
    return identity;
  }

  /**
   * Refuses to extend a session established before a password reset or an enrollment.
   * `openIdJwtStrategy` already refuses that session's bearers; spending its refresh grant would
   * mint a fresh one dated after the cutoff. The session is ended here, against the user the check
   * ran for, because the caller's own teardown only knows the identity the session tokens carry,
   * and a session dated by its identity cookie may carry none.
   */
  function assertOpenIDSessionCurrent(
    req: OpenIDRequest,
    res: OpenIDResponse | undefined,
    user: OpenIDUser,
    refreshToken?: string,
  ) {
    if (user._id == null) {
      return;
    }
    const userId = user._id.toString();
    const retired = isOpenIDSessionRetired({
      parsedCookies: req.headers?.cookie ? cookies.parse(req.headers.cookie) : {},
      sessionTokens: req.session?.openidTokens,
      user: { ...user, _id: userId },
      jwtRefreshSecret: getJwtRefreshSecret(),
      refreshToken,
    });
    if (!retired) {
      return;
    }
    logger.warn(
      `[refreshController] OpenID session predates enrollment or password reset: userId=${userId}`,
    );
    if (res) {
      clearOpenIDAuthTokens(req, res, userId, user.tenantId);
    }
    throw createOpenIDSessionRetiredError();
  }

  async function refreshOpenIDUser({
    req,
    res,
    user,
    refreshToken,
    browserRefreshToken,
    strategyName,
    assertLeaseOwned,
    deferPublication = false,
    providerSession,
  }: RefreshOpenIDUserArgs): Promise<OpenIDRefreshResolution> {
    assertOpenIDSessionCurrent(req, res, user);
    const previousSessionTokens = deferPublication ? req.session?.openidTokens : undefined;
    const hadSessionTokens = Boolean(req.session && 'openidTokens' in req.session);
    const identityContext = seedRefreshSession({
      req,
      user,
      refreshToken,
      browserRefreshToken,
      providerSession,
    });
    let tokenset: OpenIDTokenSet | null;
    try {
      tokenset = await refreshOpenIDSession(req, res, user, 'id_token', identityContext, {
        forceRefresh: true,
        ...(assertLeaseOwned ? { assertLeaseOwned } : {}),
        ...(deferPublication ? { deferPublication: true } : {}),
      });
    } finally {
      if (deferPublication && req.session) {
        if (hadSessionTokens) {
          req.session.openidTokens = previousSessionTokens;
        } else {
          delete req.session.openidTokens;
        }
      }
    }
    return resolveOpenIDRefreshResult({ tokenset, strategyName });
  }

  /** An admin bridged grant also completes the bridge flight, with the tokens at the top level
   *  and no browser publication. A browser reader cannot publish that result, so it answers a
   *  retryable `503` and keeps the browser's cookies, instead of a sign-in redirect. */
  function assertBrowserPublication(result: SharedOpenIDRefreshResult | null): void {
    if (result && !result.tokenset && (result as Partial<TokenResult>).access_token) {
      throw new ProviderSessionUnavailableError(
        'OpenID refresh bridge result belongs to an admin refresh',
      );
    }
  }

  async function recoverOpenIDRefreshBridge({
    req,
    res,
    refreshToken,
    bridgedRefreshToken,
    bridgeUser,
    bridgeProviderSession,
    markerProviderSession,
  }: RecoverOpenIDRefreshBridgeInput): Promise<SharedOpenIDRefreshResult> {
    assertOpenIDSessionCurrent(req, res, bridgeUser, refreshToken);
    const mode = await providerSessionAuthorizer.getMode();
    /** A missing side is not a mismatch: only a disagreement between two recorded refs denies. */
    const bridgeMarkerMismatch =
      bridgeProviderSession != null &&
      markerProviderSession != null &&
      !isSameProviderSessionRef(bridgeProviderSession, markerProviderSession);
    if (mode !== 'off' && bridgeMarkerMismatch) {
      throw createOpenIDSessionEndedError('OpenID recovery bridge provider session mismatch');
    }
    /** Mode 'off' still carries whichever ref the marker or bridge already recorded forward,
     *  unchecked; it only skips the mismatch denial above, never the ref itself. */
    const boundProviderSession = markerProviderSession ?? bridgeProviderSession ?? null;
    const userId = bridgeUser._id.toString();
    const key = createRefreshTokenBridgeFlightKey({
      oldRefreshToken: refreshToken,
      userId,
      tenantId: bridgeUser.tenantId,
      openidIssuer: bridgeUser.openidIssuer,
    });
    if (!key) {
      throw new Error('OpenID refresh bridge coordination key is unavailable');
    }

    const flight = await acquireOpenIDRefreshFlight({ key });
    if (!flight.acquired) {
      const resolved = await waitForOpenIDRefreshFlight({ key });
      assertBrowserPublication(resolved);
      if (resolved?.tokenset?.refresh_token === refreshToken) {
        /** A publication of the presented token itself (the login publication when
         *  `OPENID_REUSE_TOKENS` is on), not a result that replaces it. Its tokens are spent, and
         *  its completed flight holds the key, so the successor cannot be granted until it ends. */
        throw new ProviderSessionUnavailableError(
          'OpenID refresh bridge flight holds a publication of the presented token',
        );
      }
      if (!resolved?.appAuthToken || !resolved.__flightOwnerId) {
        throw new Error('OpenID refresh bridge coordination is temporarily unavailable');
      }
      const publicationGeneration = {
        key,
        ownerId: resolved.__flightOwnerId,
        createdAt: resolved.__flightCreatedAt,
      };
      const publishedAppAuthToken = await sendOpenIDAuthResponse({
        tokenset: resolved.tokenset,
        user: bridgeUser,
        existingRefreshToken: refreshToken,
        openidSubject: resolved.claims.sub,
        openidIssuer: resolved.openidIssuer,
        predecessorIdentity: {
          userId,
          tenantId: bridgeUser.tenantId,
          openidIssuer: bridgeUser.openidIssuer,
        },
        predecessorAccessToken: resolved.predecessorAccessToken,
        providerSession: resolved.providerSession ?? boundProviderSession,
        req,
        res,
        assertLeaseOwned: () => assertOpenIDRefreshFlightAvailable(publicationGeneration),
        publicationGeneration,
        commitPublication: async () => {},
        preparePublication: false,
      });
      return { ...resolved, appAuthToken: publishedAppAuthToken ?? resolved.appAuthToken };
    }

    return withOpenIDRefreshFlightLease({
      key,
      ownerId: flight.ownerId,
      operation: async ({ assertLeaseOwned, markLeaseSettled }: LeaseContext) => {
        let completionIndeterminate = false;
        try {
          const resolved = await refreshOpenIDUser({
            req,
            res,
            user: bridgeUser,
            refreshToken: bridgedRefreshToken,
            browserRefreshToken: refreshToken,
            strategyName: 'refreshController (bridge recovery)',
            assertLeaseOwned,
            deferPublication: true,
            providerSession: boundProviderSession,
          });
          const { tokenset, user, error } = resolved;
          const resolvedUserId = user?._id?.toString();
          if (!user || error || !resolvedUserId || resolvedUserId !== userId) {
            if (resolvedUserId && resolvedUserId !== userId) {
              logger.warn(
                '[refreshController] Bridge recovery resolved a different user; refusing token issuance',
                { cookieUserId: userId, resolvedUserId },
              );
            }
            throw new Error('Invalid OpenID refresh token');
          }

          await assertLeaseOwned();
          const recoveredProviderSession =
            tokenset.providerSession ?? boundProviderSession ?? undefined;
          let graceBridgeVersion: string | null = null;
          try {
            graceBridgeVersion = await storeRefreshTokenBridge({
              oldRefreshToken: refreshToken,
              newRefreshToken: tokenset.refresh_token || bridgedRefreshToken,
              userId,
              tenantId: bridgeUser.tenantId,
              openidIssuer: bridgeUser.openidIssuer,
              ttl: bridgeGraceMs,
              providerSession: recoveredProviderSession,
            });
          } catch (graceError) {
            logger.warn(
              '[refreshController] Bridge grace-period storage failed after successful recovery',
              toOpenIDLogArgument(graceError),
            );
          }
          if (graceBridgeVersion) {
            try {
              await assertLeaseOwned();
            } catch (ownershipError) {
              /** Ownership must be proven, not merely unreadable; see the note in `session.ts`. */
              if (!isOpenIDRefreshOwnershipError(ownershipError)) {
                logger.warn(
                  '[refreshController] Keeping the grace bridge; lease ownership is undetermined',
                  { userId, error: (ownershipError as Error)?.message },
                );
                throw ownershipError;
              }
              try {
                await deleteRefreshTokenBridges({
                  refreshTokens: [refreshToken],
                  userId,
                  tenantId: bridgeUser.tenantId,
                  version: graceBridgeVersion,
                });
              } catch (cleanupError) {
                logger.warn(
                  '[refreshController] Failed to remove grace bridge after ownership loss',
                  toOpenIDLogArgument(cleanupError),
                );
              }
              throw ownershipError;
            }
          }

          const publication: { result?: SharedOpenIDRefreshResult } = {};
          const sharedResult = {
            tokenset,
            claims: resolved.claims,
            openidIssuer: resolved.openidIssuer,
            expires_at: tokenset.expires_at,
            providerSession: recoveredProviderSession,
          };
          const appAuthToken = await sendOpenIDAuthResponse({
            tokenset,
            user: bridgeUser,
            existingRefreshToken: refreshToken,
            openidSubject: resolved.claims.sub,
            openidIssuer: resolved.openidIssuer,
            predecessorIdentity: {
              userId,
              tenantId: bridgeUser.tenantId,
              openidIssuer: bridgeUser.openidIssuer,
            },
            providerSession: recoveredProviderSession ?? null,
            req,
            res,
            assertLeaseOwned,
            publicationGeneration: {
              key,
              ownerId: flight.ownerId,
              createdAt: flight.flight?.createdAt
                ? new Date(flight.flight.createdAt).getTime()
                : Date.now(),
            },
            commitPublication: async (preparedAppAuthToken, publishedTokenset, metadata) => {
              const result = {
                ...sharedResult,
                tokenset: publishedTokenset,
                expires_at: publishedTokenset.expires_at,
                appAuthToken: preparedAppAuthToken,
                ...metadata,
              };
              let completed: RefreshFlightRecord | null = null;
              try {
                completed = await completeOpenIDRefreshFlight({
                  key,
                  ownerId: flight.ownerId,
                  tokens: result,
                });
              } catch (completionError) {
                completionIndeterminate = true;
                try {
                  const observed = await assertOpenIDRefreshFlightAvailable({
                    key,
                    ownerId: flight.ownerId,
                  });
                  if (typeof observed === 'object') {
                    completed = observed;
                    completionIndeterminate = false;
                  }
                } catch {
                  /** Preserve the pending generation when completion cannot be observed. */
                }
                if (!completed) {
                  throw completionError;
                }
              }
              if (!completed) {
                throw createOpenIDRefreshOwnershipError(
                  'OpenID refresh bridge coordination ownership was lost',
                );
              }
              publication.result = result;
              markLeaseSettled();
            },
          });
          if (!publication.result || publication.result.appAuthToken !== appAuthToken) {
            throw new Error('OpenID refresh bridge publication did not settle');
          }
          return publication.result;
        } catch (error) {
          if (!completionIndeterminate) {
            try {
              await failOpenIDRefreshFlight({
                key,
                ownerId: flight.ownerId,
                error: error instanceof Error ? error : new Error('OpenID bridge recovery failed'),
              });
            } catch (flightError) {
              logger.warn('[refreshController] Failed to mark refresh bridge flight failed', {
                error: (flightError as Error)?.message,
              });
            }
          } else {
            logger.warn(
              '[refreshController] Keeping an indeterminate bridge generation recoverable',
            );
          }
          throw error;
        }
      },
    });
  }

  /** Denial cleanup: removes only the records bound to the denied credential and never clears
   *  auth cookies, matching the no-cookie-clear denial contract. */
  async function denyProviderSessionPublication({
    req,
    nextRefreshToken,
    bridgeVersion,
    effectiveExistingRefreshToken,
    acceptedBridgeIdentity,
    deniedRef,
  }: {
    req: OpenIDRequest;
    nextRefreshToken: string;
    bridgeVersion: string | null;
    effectiveExistingRefreshToken?: string;
    acceptedBridgeIdentity: RefreshTokenBridgeIdentity;
    deniedRef: ProviderSessionRef | null;
  }): Promise<void> {
    try {
      await deleteOpenIDSession(nextRefreshToken);
    } catch (cleanupError) {
      logger.warn(
        '[refreshController] Failed to remove the denied session',
        toOpenIDLogArgument(cleanupError),
      );
    }
    if (bridgeVersion && effectiveExistingRefreshToken) {
      try {
        await deleteRefreshTokenBridges({
          refreshTokens: [effectiveExistingRefreshToken],
          userId: acceptedBridgeIdentity.userId,
          tenantId: acceptedBridgeIdentity.tenantId,
          version: bridgeVersion,
        });
      } catch (cleanupError) {
        logger.warn(
          '[refreshController] Failed to remove the denied bridge',
          toOpenIDLogArgument(cleanupError),
        );
      }
    }
    try {
      await reloadOpenIDSessionIfPersisted(req?.session);
    } catch (reloadError) {
      logger.warn(
        '[refreshController] Could not confirm session state before clearing a denied provider session',
        toOpenIDLogArgument(reloadError),
      );
    }
    const sessionRef = req?.session?.openidTokens?.providerSession;
    if (
      req?.session &&
      sessionRef &&
      deniedRef &&
      isSameProviderSessionRef(sessionRef, deniedRef)
    ) {
      delete req.session.openidTokens;
    }
  }

  async function sendOpenIDAuthResponse({
    tokenset,
    user,
    existingRefreshToken,
    openidSubject,
    openidIssuer,
    predecessorIdentity,
    predecessorAccessToken,
    rejectedRefreshTokens = [],
    req,
    res,
    assertLeaseOwned,
    publicationGeneration,
    commitPublication,
    preparePublication = true,
    discardSessionTokens = false,
    providerSession,
  }: SendOpenIDAuthResponseInput): Promise<string | undefined> {
    const userId = user._id.toString();
    const publicationIdentity = predecessorIdentity ?? {
      userId,
      tenantId: user.tenantId,
      openidIssuer: user.openidIssuer,
    };
    const publicationRefreshToken = existingRefreshToken || tokenset.refresh_token;
    if (!commitPublication && publicationRefreshToken) {
      const key = createRefreshTokenBridgeFlightKey({
        oldRefreshToken: publicationRefreshToken,
        userId: publicationIdentity.userId,
        tenantId: publicationIdentity.tenantId,
        openidIssuer: publicationIdentity.openidIssuer,
        ...(existingRefreshToken ? {} : { signIn: true }),
      });
      if (key) {
        const flight = await acquireOpenIDRefreshFlight({ key });
        if (!flight.acquired) {
          const shared = await waitForOpenIDRefreshFlight({ key });
          assertBrowserPublication(shared);
          if (!shared?.appAuthToken || !shared.__flightOwnerId) {
            throw new Error('OpenID authentication publication is temporarily unavailable');
          }
          const sharedGeneration = {
            key,
            ownerId: shared.__flightOwnerId,
            createdAt: shared.__flightCreatedAt,
          };
          return sendOpenIDAuthResponse({
            tokenset: shared.tokenset,
            user,
            existingRefreshToken,
            openidSubject: shared.claims.sub,
            openidIssuer: shared.openidIssuer,
            predecessorIdentity: publicationIdentity,
            predecessorAccessToken: shared.predecessorAccessToken,
            providerSession: shared.providerSession ?? providerSession,
            rejectedRefreshTokens,
            req,
            res,
            assertLeaseOwned: () => assertOpenIDRefreshFlightAvailable(sharedGeneration),
            publicationGeneration: sharedGeneration,
            commitPublication: async () => {},
            preparePublication: false,
            discardSessionTokens,
          });
        }
        let completionStarted = false;
        return withOpenIDRefreshFlightLease({
          key,
          ownerId: flight.ownerId,
          operation: async ({ assertLeaseOwned, markLeaseSettled }) =>
            sendOpenIDAuthResponse({
              tokenset,
              user,
              existingRefreshToken,
              openidSubject,
              openidIssuer,
              predecessorIdentity: publicationIdentity,
              providerSession,
              rejectedRefreshTokens,
              req,
              res,
              assertLeaseOwned,
              publicationGeneration: {
                key,
                ownerId: flight.ownerId,
                createdAt: flight.flight?.createdAt
                  ? new Date(flight.flight.createdAt).getTime()
                  : Date.now(),
              },
              discardSessionTokens,
              commitPublication: async (appAuthToken, publishedTokenset, metadata) => {
                const completed = await completeOpenIDRefreshFlight({
                  key,
                  ownerId: flight.ownerId,
                  onWriteStart: () => {
                    completionStarted = true;
                  },
                  tokens: {
                    tokenset: publishedTokenset,
                    claims: { sub: openidSubject ?? user.openidId ?? userId },
                    openidIssuer: openidIssuer ?? user.openidIssuer,
                    expires_at: publishedTokenset.expires_at,
                    appAuthToken,
                    ...metadata,
                  },
                });
                if (!completed) {
                  throw createOpenIDRefreshOwnershipError(
                    'OpenID authentication publication was revoked before completion',
                  );
                }
                markLeaseSettled();
              },
            }),
        }).catch(async (error) => {
          /** A completion write may have succeeded despite a lost acknowledgement. */
          if (!completionStarted) {
            try {
              await failOpenIDRefreshFlight({
                key,
                ownerId: flight.ownerId,
                error: error instanceof Error ? error : new Error('OpenID publication failed'),
              });
            } catch (flightError) {
              logger.warn('[refreshController] Failed to settle authentication publication', {
                error: toOpenIDLogArgument(flightError),
              });
            }
          }
          throw error;
        });
      }
    }
    if (assertLeaseOwned) {
      await assertLeaseOwned();
    }
    await reloadOpenIDSessionIfPersisted(req?.session);
    if (discardSessionTokens && req?.session?.openidTokens) {
      delete req.session.openidTokens;
    }
    let effectiveTokenset = tokenset;
    let effectiveExistingRefreshToken = existingRefreshToken;
    let usesAdvancedSession = false;
    const currentSessionTokens = req?.session?.openidTokens;
    const proposedRefreshToken = tokenset.refresh_token || existingRefreshToken;
    const refreshTokenAdvanced = Boolean(
      currentSessionTokens?.refreshToken &&
        !rejectedRefreshTokens.includes(currentSessionTokens.refreshToken) &&
        currentSessionTokens.refreshToken !== existingRefreshToken &&
        currentSessionTokens.refreshToken !== proposedRefreshToken,
    );
    const candidatePredecessorAccessToken =
      predecessorAccessToken ?? tokenset.__predecessorAccessToken;
    const accessTokenAdvanced = Boolean(
      candidatePredecessorAccessToken &&
        currentSessionTokens?.accessToken &&
        currentSessionTokens.accessToken !== candidatePredecessorAccessToken &&
        currentSessionTokens.accessToken !== tokenset.access_token,
    );
    if ((refreshTokenAdvanced || accessTokenAdvanced) && currentSessionTokens) {
      if (!currentSessionTokens.accessToken) {
        throw new Error('OpenID refresh result was superseded by an incomplete session state');
      }
      logger.debug(
        '[refreshController] Using the advanced session instead of a stale flight result',
      );
      effectiveExistingRefreshToken = currentSessionTokens.refreshToken;
      effectiveTokenset = {
        access_token: currentSessionTokens.accessToken,
        id_token: currentSessionTokens.idToken,
        refresh_token: currentSessionTokens.refreshToken,
        expires_at: currentSessionTokens.accessTokenExpiresAt,
      };
      usesAdvancedSession = true;
    }
    const advancedSessionGeneration = usesAdvancedSession
      ? (() => {
          const key = currentSessionTokens?.publicationFlightKey;
          const ownerId = currentSessionTokens?.publicationFlightOwnerId;
          const createdAt = currentSessionTokens?.publicationFlightCreatedAt;
          if (!key && !ownerId) return undefined;
          if (!key || !ownerId) {
            throw createOpenIDRefreshOwnershipError(
              'OpenID advanced session publication generation is incomplete',
            );
          }
          return { key, ownerId, createdAt };
        })()
      : undefined;
    if (advancedSessionGeneration) {
      await assertOpenIDRefreshSessionGenerationAvailable(advancedSessionGeneration);
    }
    const effectiveSessionGeneration = advancedSessionGeneration ?? publicationGeneration;
    const acceptedSessionIdentity: AuthIdentityContext = usesAdvancedSession
      ? {
          appUserId: currentSessionTokens?.appUserId ?? userId,
          openidSubject:
            currentSessionTokens?.openidSubject ?? openidSubject ?? user.openidId ?? userId,
          tenantId: currentSessionTokens?.tenantId ?? user.tenantId,
          openidIssuer: currentSessionTokens?.openidIssuer ?? openidIssuer ?? user.openidIssuer,
        }
      : {
          appUserId: userId,
          openidSubject: openidSubject ?? user.openidId ?? userId,
          tenantId: user.tenantId,
          openidIssuer: openidIssuer ?? user.openidIssuer,
        };
    const acceptedBridgeIdentity = {
      userId: acceptedSessionIdentity.appUserId ?? userId,
      tenantId: acceptedSessionIdentity.tenantId,
      openidIssuer: acceptedSessionIdentity.openidIssuer,
    };
    let resolvedProviderSession: ProviderSessionRef | null | undefined;
    if (usesAdvancedSession) {
      /** The adopted session owns this publication, so its own provider-session binding wins
       *  over a stale request's explicit ref — otherwise a live old SID could authorize
       *  publication of tokens bound to a session it never belonged to. */
      resolvedProviderSession = currentSessionTokens?.providerSession ?? null;
    } else if (providerSession !== undefined) {
      resolvedProviderSession = providerSession;
    } else {
      resolvedProviderSession =
        tokenset.providerSession ?? deriveProviderSessionFromClaims(tokenset);
    }
    const assertSettledPublicationAvailable = async (): Promise<void> => {
      if (publicationGeneration) {
        await assertOpenIDRefreshFlightAvailable(publicationGeneration);
      }
      if (
        advancedSessionGeneration &&
        (advancedSessionGeneration.key !== publicationGeneration?.key ||
          advancedSessionGeneration.ownerId !== publicationGeneration?.ownerId)
      ) {
        await assertOpenIDRefreshSessionGenerationAvailable(advancedSessionGeneration);
      }
    };
    const nextRefreshToken = effectiveTokenset.refresh_token || effectiveExistingRefreshToken;
    if (!nextRefreshToken) {
      throw new Error('OpenID refresh returned no refresh token');
    }

    let authTokenset = effectiveTokenset;
    const effectiveExpiresAt = effectiveTokenset.expires_at;
    if (effectiveTokenset.expires_in == null && Number.isFinite(effectiveExpiresAt)) {
      authTokenset = {
        ...effectiveTokenset,
        expires_in: Math.max(0, Math.floor((effectiveExpiresAt as number) - Date.now() / 1000)),
      };
    }
    const preparedAppAuthToken = getOpenIDAppAuthToken(
      authTokenset,
      req.session?.openidTokens?.idToken,
    );
    if (!preparedAppAuthToken) {
      throw new Error('OpenID refresh returned no application authentication token');
    }
    let bridgeVersion: string | null = null;
    const rotated =
      !!effectiveExistingRefreshToken && nextRefreshToken !== effectiveExistingRefreshToken;

    if (preparePublication) {
      if (assertLeaseOwned) {
        await assertLeaseOwned();
      }
      try {
        await storeOpenIDSession(
          acceptedSessionIdentity.appUserId ?? userId,
          nextRefreshToken,
          acceptedSessionIdentity.tenantId,
          effectiveExistingRefreshToken,
          { providerSession: resolvedProviderSession ?? undefined },
        );
      } catch (error) {
        if (rotated && effectiveExistingRefreshToken) {
          try {
            await storeRefreshTokenBridge({
              oldRefreshToken: effectiveExistingRefreshToken,
              newRefreshToken: nextRefreshToken,
              ...acceptedBridgeIdentity,
              ttl: bridgeGraceMs,
              providerSession: resolvedProviderSession ?? undefined,
            });
          } catch (bridgeError) {
            logger.warn(
              '[refreshController] Failed to preserve a rotated token after durable-session failure',
              toOpenIDLogArgument(bridgeError),
            );
          }
        }
        throw error;
      }

      if (rotated && effectiveExistingRefreshToken) {
        try {
          bridgeVersion = await storeRefreshTokenBridge({
            oldRefreshToken: effectiveExistingRefreshToken,
            newRefreshToken: nextRefreshToken,
            ...acceptedBridgeIdentity,
            ttl: bridgeGraceMs,
            providerSession: resolvedProviderSession ?? undefined,
          });
        } catch (bridgeError) {
          logger.warn(
            '[refreshController] Failed to store the publication recovery bridge',
            toOpenIDLogArgument(bridgeError),
          );
        }
      }
    }

    try {
      if (assertLeaseOwned) {
        await assertLeaseOwned();
      }
      await commitPublication?.(preparedAppAuthToken, authTokenset, {
        predecessorAccessToken: candidatePredecessorAccessToken,
        acceptedIdentity: acceptedSessionIdentity,
        providerSession: resolvedProviderSession ?? undefined,
      });
      await assertSettledPublicationAvailable();

      const authOutcome = await providerSessionAuthorizer.authorize({
        ref: resolvedProviderSession,
        subject: acceptedSessionIdentity.openidSubject,
        expiresAt: providerSessionExpiry(),
        legacy: resolvedProviderSession == null,
      });
      if (!authOutcome.ok) {
        await denyProviderSessionPublication({
          req,
          nextRefreshToken,
          bridgeVersion,
          effectiveExistingRefreshToken,
          acceptedBridgeIdentity,
          deniedRef: resolvedProviderSession,
        });
        throw createOpenIDSessionEndedError();
      }

      const publishedAppAuthToken = setOpenIDAuthTokens(authTokenset, req, res, {
        userId: acceptedSessionIdentity.appUserId ?? userId,
        existingRefreshToken: effectiveExistingRefreshToken,
        tenantId: acceptedSessionIdentity.tenantId,
        openidSubject: acceptedSessionIdentity.openidSubject,
        openidIssuer: acceptedSessionIdentity.openidIssuer,
        providerSession: resolvedProviderSession ?? undefined,
      });
      if (req.session?.openidTokens && effectiveSessionGeneration) {
        req.session.openidTokens.publicationFlightKey = effectiveSessionGeneration.key;
        req.session.openidTokens.publicationFlightOwnerId = effectiveSessionGeneration.ownerId;
        req.session.openidTokens.publicationFlightCreatedAt = effectiveSessionGeneration.createdAt;
      }
      await assertSettledPublicationAvailable();
      if (publishedAppAuthToken !== preparedAppAuthToken) {
        throw new Error('OpenID authentication publication returned an inconsistent token');
      }
      return publishedAppAuthToken;
    } catch (error) {
      if (isOpenIDSessionEndedError(error) || isProviderSessionUnavailableError(error)) {
        /** Denial cleanup already ran above; an unavailable check clears nothing. */
        throw error;
      }
      if (!isOpenIDRefreshOwnershipError(error)) {
        logger.warn(
          '[refreshController] Keeping the prepared successor after an indeterminate publication failure',
          toOpenIDLogArgument(error),
        );
        throw error;
      }
      try {
        await deleteOpenIDSession(nextRefreshToken);
      } catch (cleanupError) {
        logger.warn(
          '[refreshController] Failed to remove prepared session after publication failure',
          toOpenIDLogArgument(cleanupError),
        );
      }
      if (bridgeVersion && effectiveExistingRefreshToken) {
        try {
          await deleteRefreshTokenBridges({
            refreshTokens: [effectiveExistingRefreshToken],
            userId: acceptedBridgeIdentity.userId,
            tenantId: acceptedBridgeIdentity.tenantId,
            version: bridgeVersion,
          });
        } catch (cleanupError) {
          logger.warn(
            '[refreshController] Failed to remove the owned bridge after publication revocation',
            toOpenIDLogArgument(cleanupError),
          );
        }
      }
      clearOpenIDAuthTokens(
        req,
        res,
        acceptedSessionIdentity.appUserId ?? userId,
        acceptedSessionIdentity.tenantId,
      );
      throw error;
    }
  }

  return {
    recoverOpenIDRefreshBridge,
    revokeOpenIDRefreshTokenChain,
    refreshOpenIDUser,
    resolveOpenIDRefreshResult,
    sendOpenIDAuthResponse,
    __internals: { getTokenClaims, seedRefreshSession },
  };
}
