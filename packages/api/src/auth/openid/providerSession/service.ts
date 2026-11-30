import { DEFAULT_REFRESH_TOKEN_EXPIRY } from '@librechat/data-schemas';
import type {
  ProviderSessionOperationData,
  ProviderSessionEstablishResult,
  ProviderSessionAuthorizeResult,
  ProviderSessionRevokeResult,
} from '@librechat/data-schemas';
import type { ProviderSessionRef } from 'librechat-data-provider';
import type {
  EstablishOAuthProviderSessionInput,
  PersistOpenIDAdminProviderSessionBindingDeps,
  PersistOpenIDAdminProviderSessionBindingInput,
} from './callback';
import type { BackchannelLogoutRegistration, ResolvedBackchannelLogoutConfig } from './config';
import type { ProviderSessionAuthorizer } from './authorize';
import type { OpenIdIssuerSource } from '~/auth/openid';
import type { OpenIDLogger } from '../types';
import {
  establishOpenIDCallbackProviderSession,
  persistOpenIDAdminProviderSessionBinding,
} from './callback';
import { resolveBackchannelLogoutConfig, createMemoizedConfigLoader } from './config';
import { createProviderSessionAuthorizer } from './authorize';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getOpenIdIssuer } from '~/auth/openid';
import { math } from '~/utils/math';

export interface ProviderSessionServiceMethods {
  establish: (data: ProviderSessionOperationData) => Promise<ProviderSessionEstablishResult>;
  authorize: (data: ProviderSessionOperationData) => Promise<ProviderSessionAuthorizeResult>;
  revoke: (data: ProviderSessionOperationData) => Promise<ProviderSessionRevokeResult>;
}

export interface CreateProviderSessionServiceOptions {
  methods: ProviderSessionServiceMethods;
  /** Resolves the deployment app config; only `registration` is read. */
  getAppConfig: (options: {
    baseOnly: boolean;
  }) => Promise<{ registration?: BackchannelLogoutRegistration } | null | undefined>;
  /** Returns the configured OpenID client, throwing when OpenID is not set up. */
  getOpenIdClient: () => OpenIdIssuerSource;
  /** Returns the configured OpenID client ID, read lazily per call so a runtime config change
   *  is picked up without restarting the service. */
  getClientId: () => string | undefined;
  /** Lifetime of the OpenID login session that holds a pending login's state; the floor of
   *  `callbackGraceMs`. */
  getLoginSessionMaxAgeMs: () => number;
  /** Stores the admin-exchange refresh token with its provider-session binding. */
  storeOpenIDSession: PersistOpenIDAdminProviderSessionBindingDeps['storeOpenIDSession'];
  logger: OpenIDLogger;
}

export interface ProviderSessionService {
  getProviderSessionAuthorizer: () => ProviderSessionAuthorizer;
  /** After `initializeBackchannelLogoutConfig()` resolves, returns the loaded value with no I/O
   *  and cannot reject, so mode `'off'` has no failure path on a request. */
  getBackchannelLogoutConfig: () => Promise<ResolvedBackchannelLogoutConfig>;
  /** Loads the config before the server accepts requests. A failure rejects, so the server does
   *  not start with an unknown mode, and no request falls back to a default. */
  initializeBackchannelLogoutConfig: () => Promise<void>;
  /** `{ issuer, clientId }` for the configured OpenID provider, normalized the same way login
   *  does, or `null` when OpenID is not configured. */
  getProviderSessionClient: () => { issuer: string; clientId: string } | null;
  /** Whether an OpenID client ID is configured, whether or not discovery has finished. */
  isOpenIdConfigured: () => boolean;
  revokeProviderSession: (
    data: ProviderSessionOperationData,
  ) => Promise<ProviderSessionRevokeResult>;
  /** Lazy proxy: each method resolves `getProviderSessionAuthorizer()` per call, so callers can
   *  capture this object once, at construction time. */
  providerSessionAuthorizer: ProviderSessionAuthorizer;
  /** OAuth callback step, run before any cookie setter: `null` for a non-OpenID login,
   *  `undefined` once `res` has redirected on denial, so the caller must stop. */
  establishOAuthProviderSession: (
    input: EstablishOAuthProviderSessionInput,
  ) => Promise<ProviderSessionRef | null | undefined>;
  /** Admin-panel OAuth step: persists the exchange credential's provider-session binding. */
  persistOAuthAdminBinding: (input: PersistOpenIDAdminProviderSessionBindingInput) => Promise<void>;
}

/** Wires the provider-session authorizer, its config loader, and the OpenID client lookup from
 *  injected deps. Memoized only on success; a failed config load is never cached. */
export function createProviderSessionService({
  methods,
  getAppConfig,
  getOpenIdClient,
  getClientId,
  getLoginSessionMaxAgeMs,
  storeOpenIDSession,
  logger,
}: CreateProviderSessionServiceOptions): ProviderSessionService {
  async function loadBackchannelLogoutConfig(): Promise<ResolvedBackchannelLogoutConfig> {
    const appConfig = await getAppConfig({ baseOnly: true });
    return resolveBackchannelLogoutConfig(appConfig?.registration, getLoginSessionMaxAgeMs());
  }

  const getBackchannelLogoutConfig = createMemoizedConfigLoader(loadBackchannelLogoutConfig);

  let authorizer: ProviderSessionAuthorizer | null = null;
  function getProviderSessionAuthorizer(): ProviderSessionAuthorizer {
    if (!authorizer) {
      authorizer = createProviderSessionAuthorizer({
        methods: { establish: methods.establish, authorize: methods.authorize },
        getConfig: getBackchannelLogoutConfig,
        logger,
      });
    }
    return authorizer;
  }

  async function initializeBackchannelLogoutConfig(): Promise<void> {
    try {
      await getBackchannelLogoutConfig();
    } catch (error) {
      logger.error(
        '[ProviderSession] Startup load of openidBackchannelLogout config failed',
        getSafeErrorMetadata(error),
      );
      throw error;
    }
  }

  function getProviderSessionClient(): { issuer: string; clientId: string } | null {
    const clientId = getClientId();
    if (!clientId) {
      return null;
    }

    let openidClient: OpenIdIssuerSource;
    try {
      openidClient = getOpenIdClient();
    } catch {
      return null;
    }

    const issuer = getOpenIdIssuer(openidClient);
    return issuer ? { issuer, clientId } : null;
  }

  function isOpenIdConfigured(): boolean {
    return Boolean(getClientId());
  }

  function revokeProviderSession(
    data: ProviderSessionOperationData,
  ): Promise<ProviderSessionRevokeResult> {
    return methods.revoke(data);
  }

  const providerSessionAuthorizer: ProviderSessionAuthorizer = {
    establish: (input) => getProviderSessionAuthorizer().establish(input),
    authorize: (input) => getProviderSessionAuthorizer().authorize(input),
    preCheck: (input) => getProviderSessionAuthorizer().preCheck(input),
    getMode: () => getProviderSessionAuthorizer().getMode(),
  };

  async function establishOAuthProviderSession(
    input: EstablishOAuthProviderSessionInput,
  ): Promise<ProviderSessionRef | null | undefined> {
    const { user, session } = input.req;
    if (!user || user.provider !== 'openid') {
      return null;
    }

    const result = await establishOpenIDCallbackProviderSession(
      {
        authorizer: providerSessionAuthorizer,
        getProviderSessionClient,
        logger,
        /** Read per call, like the session it binds, so a changed env value applies. */
        refreshTokenExpiryMs: math(process.env.REFRESH_TOKEN_EXPIRY, DEFAULT_REFRESH_TOKEN_EXPIRY),
      },
      {
        getClaims: () => user.tokenset!.claims(),
        callbackIssuedAt: session?.openidLoginIssuedAt
          ? new Date(session.openidLoginIssuedAt)
          : undefined,
        res: input.res,
        clientDomain: input.clientDomain,
        adminCallbackUrl: input.adminCallbackUrl,
      },
    );
    return result.ok ? result.ref : undefined;
  }

  function persistOAuthAdminBinding(
    input: PersistOpenIDAdminProviderSessionBindingInput,
  ): Promise<void> {
    return persistOpenIDAdminProviderSessionBinding(
      { authorizer: providerSessionAuthorizer, storeOpenIDSession, logger },
      input,
    );
  }

  return {
    getProviderSessionAuthorizer,
    getBackchannelLogoutConfig,
    initializeBackchannelLogoutConfig,
    getProviderSessionClient,
    isOpenIdConfigured,
    revokeProviderSession,
    providerSessionAuthorizer,
    establishOAuthProviderSession,
    persistOAuthAdminBinding,
  };
}
