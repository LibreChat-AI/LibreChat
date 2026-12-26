import { EXHIBITS_CONFIG_KEY } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ServedGrant, SlotGrant, SlotTicket, ViewGrant } from './token';
import type { ContentAddress, Shown } from './content';
import { isLegacyCredential } from '../../credentials';
import { resolveArtifactOrigin } from './address';
import { createViewTokens } from './token';
import { contentOf } from './content';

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

/** For what is shown inside another artifact. */
export interface SlotLinks {
  /** The place that a ticket is for, unless it is forged, damaged or expired. */
  read: (ticket: string) => SlotTicket | undefined;
  /** Where the artifact in it is loaded from, or nothing when none is served. */
  address: (
    grant: SlotGrant,
    shown: Shown,
    config?: AppConfig,
  ) => (ContentAddress & { expiresAt: Date }) | null;
}

const isUrl = (value?: string): value is string => value !== undefined && URL.canParse(value);

export const configuredOrigin = (
  env: OriginEnv,
  config?: AppConfig,
): ReturnType<typeof resolveArtifactOrigin> =>
  resolveArtifactOrigin({
    ...config?.[EXHIBITS_CONFIG_KEY]?.origin,
    appUrls: [env.DOMAIN_CLIENT, env.DOMAIN_SERVER].filter(isUrl),
  });

/** A retired default is not this server's own key, so it neither signs nor opens an address. */
const ownKey = (key?: string): string | undefined =>
  isLegacyCredential('CREDS_KEY', key) ? undefined : key;

export const configuredTokens = (env: OriginEnv): ReturnType<typeof createViewTokens> =>
  createViewTokens({ current: ownKey(env.CREDS_KEY), previous: ownKey(env.CREDS_KEY_PREVIOUS) });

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

/** The token in an address of artifact content. */
const TOKEN = /\/exhibit\/([\w.-]+)\//;

/** An address that ends within this has as good as ended for a page that loads from it. */
const SOON_MS = 60_000;

/** What an address was made for, and whether it has ended. */
export interface ReadAddress {
  grant: ServedGrant;
  hasEnded: boolean;
}

/**
 * What an address was made for, also after it has ended: an open page asks about what it shows,
 * and an address that is old is not one that was taken back. Nothing is served to it.
 */
export function createAddressReader(env: OriginEnv): (url: string) => ReadAddress | undefined {
  const tokens = configuredTokens(env);
  return (url) => {
    const token = TOKEN.exec(url)?.[1];
    if (token === undefined || !tokens) {
      return undefined;
    }
    const grant = tokens.verify(token, 0);
    return grant && { grant, hasEnded: !tokens.verify(token, Date.now() + SOON_MS) };
  };
}

export function createSlotLinks(env: OriginEnv): SlotLinks {
  const tokens = configuredTokens(env);
  return {
    read: (ticket) => tokens?.verifyTicket(ticket),
    address(grant, shown, config) {
      const origin = configuredOrigin(env, config);
      if (!tokens || !origin.ok) {
        return null;
      }
      const { token, expiresAt } = tokens.sign(grant);
      const base = `${origin.value.of(grant.artifactId)}/exhibit/${token}/`;
      return { ...contentOf(base, shown), expiresAt };
    },
  };
}
