import type { BackgroundSignInGrant, BackgroundSignInProvider } from './service';
import type { OpenIDRefreshParams } from '~/auth/refresh';
import { BackgroundSignInError, BackgroundSignInRefusedError } from './errors';
import { applyGoogleOfflineAuth, getOpenIdIssuer } from '~/auth/openid';
import { getOpenIDAuthorizationAudience } from '~/utils/oidc';
import { resolveOAuthCallbackUrl } from '~/oauth/url';

const OFFLINE_ACCESS = 'offline_access';
/** Every other failure says nothing about the token, so it must not cost the user their sign-in. */
const REFUSED = 'invalid_grant';

interface OpenIDServerMetadata {
  issuer: string;
  scopes_supported?: string[];
  revocation_endpoint?: string;
}

interface OpenIDConfiguration {
  serverMetadata(): Readonly<OpenIDServerMetadata>;
}

interface OpenIDTokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expiresIn(): number | undefined;
  claims(): { sub: string; iss: string; exp: number } | undefined;
}

/** The parts of `openid-client` this needs, bound to its configuration type by the host. */
export interface OpenIDClient<Configuration> {
  buildAuthorizationUrl(config: Configuration, parameters: URLSearchParams): URL;
  authorizationCodeGrant(
    config: Configuration,
    currentUrl: URL,
    checks: {
      pkceCodeVerifier: string;
      expectedState: string;
      expectedNonce: string;
      idTokenExpected: true;
    },
  ): Promise<OpenIDTokens>;
  refreshTokenGrant(
    config: Configuration,
    refreshToken: string,
    parameters: Record<string, string>,
  ): Promise<OpenIDTokens>;
  tokenRevocation(
    config: Configuration,
    token: string,
    parameters: Record<string, string>,
  ): Promise<void>;
}

/** What the operator set for an ordinary sign-in. */
export interface OpenIDLogin {
  /** Where the identity provider returns to: the ordinary OpenID callback. */
  redirectUri: string;
  scope?: string;
  audience?: string;
}

/**
 * Read where a sign-in needs it, not as the process starts: one that only executes runs is given
 * none of these settings, and asks the web process instead.
 */
export function readOpenIDLogin(env: NodeJS.ProcessEnv): OpenIDLogin {
  const origin = env.DOMAIN_SERVER?.trim() || 'http://localhost:3080';
  return {
    redirectUri: resolveOAuthCallbackUrl(origin, env.OPENID_CALLBACK_URL, '/oauth/openid/callback'),
    scope: env.OPENID_SCOPE,
    audience: env.OPENID_AUDIENCE,
  };
}

export interface OpenIDBackgroundProviderDependencies<Configuration extends OpenIDConfiguration> {
  client: OpenIDClient<Configuration>;
  /** Throws until OpenID sign-in has been set up. */
  getConfig(): Configuration;
  getLogin(): OpenIDLogin;
  /** What the deployment adds when it refreshes a token. */
  getRefreshParams(): OpenIDRefreshParams;
  now?: () => number;
}

function isRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'error' in error && error.error === REFUSED;
}

/** The scopes of an ordinary sign-in, plus offline access where the provider advertises it. */
function requestedScope(scope: string | undefined, supported: string[] = []): string {
  const scopes = new Set((scope || 'openid').split(/\s+/).filter(Boolean));
  if (supported.includes(OFFLINE_ACCESS)) scopes.add(OFFLINE_ACCESS);
  return [...scopes].join(' ');
}

/** Background sign-in through the deployment's own OpenID provider, client and callback URL. */
export function createOpenIDBackgroundProvider<Configuration extends OpenIDConfiguration>({
  client,
  getConfig,
  getLogin,
  getRefreshParams,
  now = Date.now,
}: OpenIDBackgroundProviderDependencies<Configuration>): BackgroundSignInProvider {
  const config = (): Configuration => {
    try {
      return getConfig();
    } catch {
      throw new BackgroundSignInError('unavailable');
    }
  };

  function toGrant(tokens: OpenIDTokens): BackgroundSignInGrant {
    const claims = tokens.claims();
    const seconds = tokens.expiresIn();
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      ...(seconds != null ? { expiresAt: now() + seconds * 1000 } : {}),
      ...(claims
        ? { subject: claims.sub, issuer: claims.iss, idTokenExpiresAt: claims.exp * 1000 }
        : {}),
    };
  }

  return {
    issuer: () => getOpenIdIssuer(config()),
    async authorizationUrl({ state, nonce, codeChallenge }) {
      const current = config();
      const { redirectUri, scope, audience } = getLogin();
      const metadata = current.serverMetadata();
      const params = new URLSearchParams({
        state,
        nonce,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        scope: requestedScope(scope, metadata.scopes_supported),
      });
      const requested = getOpenIDAuthorizationAudience(audience);
      if (requested) params.set('audience', requested);
      applyGoogleOfflineAuth(params, { issuer: metadata.issuer, reuse: true });
      return client.buildAuthorizationUrl(current, params).href;
    },
    async exchange(callback, { state, nonce, codeVerifier }) {
      return toGrant(
        await client.authorizationCodeGrant(config(), callback, {
          pkceCodeVerifier: codeVerifier,
          expectedState: state,
          expectedNonce: nonce,
          idTokenExpected: true,
        }),
      );
    },
    async refresh(refreshToken) {
      try {
        return toGrant(
          await client.refreshTokenGrant(config(), refreshToken, { ...getRefreshParams() }),
        );
      } catch (error) {
        if (isRefusal(error)) throw new BackgroundSignInRefusedError();
        throw error;
      }
    },
    async revoke(refreshToken) {
      const current = config();
      if (!current.serverMetadata().revocation_endpoint) return;
      await client.tokenRevocation(current, refreshToken, { token_type_hint: 'refresh_token' });
    },
  };
}
