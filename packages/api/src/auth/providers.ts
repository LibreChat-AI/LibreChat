import { isEnabled } from '~/utils';

export type SocialLoginEnv = Record<string, string | undefined>;

export type OpenIdProviderSettings = {
  clientId?: string;
  clientSecret?: string;
  issuer?: string;
  scope?: string;
  sessionSecret?: string;
  usePkce?: boolean;
};

export type SocialLoginAvailability = {
  google: boolean;
  facebook: boolean;
  github: boolean;
  discord: boolean;
  apple: boolean;
  openid: boolean;
  /** True whenever all required SAML settings are present, even alongside OpenID. */
  saml: boolean;
  /** True when SAML should appear on the login page (hidden when OpenID is active). */
  samlButton: boolean;
};

const present = (value?: string): boolean => Boolean(value?.trim());

export function isOpenIdConfigured(settings: OpenIdProviderSettings): boolean {
  return (
    present(settings.clientId) &&
    (settings.usePkce === true || present(settings.clientSecret)) &&
    present(settings.issuer) &&
    present(settings.scope) &&
    present(settings.sessionSecret)
  );
}

/**
 * Resolves which social/SSO providers have their required settings present.
 * Shared by `/api/config` and `socialLogins` so both agree on every provider.
 */
export function getConfiguredSocialLogins(env: SocialLoginEnv): SocialLoginAvailability {
  const openid = isOpenIdConfigured({
    clientId: env.OPENID_CLIENT_ID,
    clientSecret: env.OPENID_CLIENT_SECRET,
    issuer: env.OPENID_ISSUER,
    scope: env.OPENID_SCOPE,
    sessionSecret: env.OPENID_SESSION_SECRET,
    usePkce: isEnabled(env.OPENID_USE_PKCE),
  });

  const saml =
    present(env.SAML_ENTRY_POINT) &&
    present(env.SAML_ISSUER) &&
    present(env.SAML_CERT) &&
    present(env.SAML_SESSION_SECRET);

  return {
    google: present(env.GOOGLE_CLIENT_ID) && present(env.GOOGLE_CLIENT_SECRET),
    facebook: present(env.FACEBOOK_CLIENT_ID) && present(env.FACEBOOK_CLIENT_SECRET),
    github: present(env.GITHUB_CLIENT_ID) && present(env.GITHUB_CLIENT_SECRET),
    discord: present(env.DISCORD_CLIENT_ID) && present(env.DISCORD_CLIENT_SECRET),
    apple:
      present(env.APPLE_CLIENT_ID) &&
      present(env.APPLE_TEAM_ID) &&
      present(env.APPLE_KEY_ID) &&
      present(env.APPLE_PRIVATE_KEY_PATH),
    openid,
    saml,
    samlButton: !openid && saml,
  };
}
