import { EXHIBITS_CONFIG_KEY } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ViewGrant } from './token';
import { resolveArtifactOrigin } from './address';
import { createViewTokens } from './token';

/** What the address of artifact content is made from, besides the configuration. */
export interface OriginEnv {
  DOMAIN_CLIENT?: string;
  DOMAIN_SERVER?: string;
  CREDS_KEY?: string;
  CREDS_KEY_PREVIOUS?: string;
}

export interface ViewLink {
  url: string;
  expiresAt: Date;
}

/** The address of one version, for a person, a public link or a shared chat, or nothing when none is served. */
export type ViewLinks = (grant: ViewGrant, config?: AppConfig) => ViewLink | null;

const isUrl = (value?: string): value is string => value !== undefined && URL.canParse(value);

export const configuredOrigin = (
  env: OriginEnv,
  config?: AppConfig,
): ReturnType<typeof resolveArtifactOrigin> =>
  resolveArtifactOrigin({
    ...config?.[EXHIBITS_CONFIG_KEY]?.origin,
    appUrls: [env.DOMAIN_CLIENT, env.DOMAIN_SERVER].filter(isUrl),
  });

export const configuredTokens = (env: OriginEnv): ReturnType<typeof createViewTokens> =>
  createViewTokens({ current: env.CREDS_KEY, previous: env.CREDS_KEY_PREVIOUS });

/** The caller checks access first. It is checked again each time the address is used. */
export function createViewLinks(env: OriginEnv): ViewLinks {
  const tokens = configuredTokens(env);
  return (grant, config) => {
    const origin = configuredOrigin(env, config);
    if (!tokens || !origin.ok) {
      return null;
    }
    const { token, expiresAt } = tokens.sign(grant);
    return { url: `${origin.value.of(grant.artifactId)}/exhibit/${token}/view`, expiresAt };
  };
}
