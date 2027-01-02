import { logger } from '@librechat/data-schemas';
import { ErrorTypes, SystemRoles } from 'librechat-data-provider';
import type { IUser, AppConfig, UserMethods, UserRecord } from '@librechat/data-schemas';
import type { QueryFilter } from 'mongoose';
import type {
  GetAppConfig,
  GetBalanceConfig,
  FindBalanceByUser,
  CreateUserIfAbsent,
} from './provision';
import type { OpenIDUserLookupResult } from '~/app/metrics';
import { isMetricsConfigured, recordOpenIDUserLookup } from '~/app/metrics';
import { EMAIL_DOMAIN_NOT_ALLOWED, isEmailDomainAllowed } from './domain';
import { profileEmail, profileText } from './profile';
import { createUserOnce } from './provision';

export type OpenIdEmailClaims = {
  email?: unknown;
  preferred_username?: unknown;
  upn?: unknown;
  [claim: string]: unknown;
};

export type OpenIdIssuerSource = {
  iss?: string;
  issuer?: string;
  serverMetadata?: () => { issuer?: string } | undefined;
};

type OpenIdLookupField = 'openidId' | 'idOnTheSource';
type OpenIdUserResolution = {
  user: IUser | null;
  error: string | null;
  migration: boolean;
  needsEmailBinding?: boolean;
};

/** The account fields an OpenID login writes from the current callback's claims. */
export type OpenIDProfile = {
  openidId: string;
  openidIssuer?: string;
  username: string;
  name?: string;
  email?: string;
  emailVerified: boolean;
  idOnTheSource?: string;
};

const OPENID_DISCOVERY_PATH = '/.well-known/openid-configuration';
const GOOGLE_OPENID_ISSUER = 'https://accounts.google.com';
const GOOGLE_OFFLINE_ACCESS_TYPE = 'offline';
const GOOGLE_OFFLINE_PROMPT = 'consent';
const LEGACY_ISSUER_FILTERS: Array<QueryFilter<IUser>['openidIssuer']> = [
  { $exists: false },
  null,
  '',
];

export interface GoogleOfflineOptions {
  accessType?: string;
  prompt?: string;
}

export function normalizeOpenIdIssuer(issuer: string | undefined): string | undefined {
  const normalized = issuer?.trim().replace(/\/+$/, '');
  if (!normalized) return undefined;
  if (!normalized.endsWith(OPENID_DISCOVERY_PATH)) return normalized;
  return normalized.slice(0, -OPENID_DISCOVERY_PATH.length) || undefined;
}

function isGoogleOpenIdIssuer(issuer: string | undefined): boolean {
  return normalizeOpenIdIssuer(issuer)?.toLowerCase() === GOOGLE_OPENID_ISSUER;
}

/**
 * Adds Google's offline-access parameters (`access_type=offline`, `prompt=consent`) so Google
 * returns a refresh token on initial and repeat sign-ins, without overriding values already set.
 *
 * - For OpenID (`URLSearchParams`), applies only when `reuse` is enabled and `issuer` normalizes
 *   to `https://accounts.google.com`.
 * - For Passport's `googleAdmin` strategy options, sets `accessType` and `prompt` when absent.
 */
export function applyGoogleOfflineAuth(
  target: URLSearchParams,
  context: { issuer?: string; reuse: boolean },
): URLSearchParams;
export function applyGoogleOfflineAuth<T extends object>(
  target: T & GoogleOfflineOptions,
): T & { accessType: string; prompt: string };
export function applyGoogleOfflineAuth<T extends object>(
  target: URLSearchParams | (T & GoogleOfflineOptions),
  context?: { issuer?: string; reuse: boolean },
): URLSearchParams | (T & { accessType: string; prompt: string }) {
  if (target instanceof URLSearchParams) {
    if (!context?.reuse || !isGoogleOpenIdIssuer(context.issuer)) {
      return target;
    }
    if (!target.has('access_type')) {
      target.set('access_type', GOOGLE_OFFLINE_ACCESS_TYPE);
    }
    if (!target.has('prompt')) {
      target.set('prompt', GOOGLE_OFFLINE_PROMPT);
    }
    return target;
  }

  return {
    ...target,
    accessType: target.accessType ?? GOOGLE_OFFLINE_ACCESS_TYPE,
    prompt: target.prompt ?? GOOGLE_OFFLINE_PROMPT,
  };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const issuerTemplateRegexCache = new Map<string, RegExp>();

/** Matches a `{tenantid}` template, as Microsoft Entra's tenant-independent metadata issuer,
 *  against one concrete path segment. */
function issuerMatchesTemplate(expectedIssuer: string, actualIssuer: string): boolean {
  if (!expectedIssuer.includes('{tenantid}')) return false;

  let regex = issuerTemplateRegexCache.get(expectedIssuer);
  if (!regex) {
    const escapedTemplate = expectedIssuer.split('{tenantid}').map(escapeRegExp).join('[^/]+');
    regex = new RegExp(`^${escapedTemplate}$`);
    issuerTemplateRegexCache.set(expectedIssuer, regex);
  }
  return regex.test(actualIssuer);
}

/** Exact match after normalization, or a `{tenantid}` template match, so a configured
 *  tenant-independent issuer accepts the concrete issuer a token actually carries. */
export function isOpenIdIssuerMatch(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  const normalizedExpected = normalizeOpenIdIssuer(expected);
  const normalizedActual = normalizeOpenIdIssuer(actual);
  if (!normalizedExpected || !normalizedActual) return false;

  return (
    normalizedActual === normalizedExpected ||
    issuerMatchesTemplate(normalizedExpected, normalizedActual)
  );
}

/**
 * The RFC 8707 resource indicator from `OPENID_RESOURCE`, sent as `resource` on the authorization,
 * authorization-code and refresh-token requests. Providers such as Logto ignore the Auth0-style
 * `audience` and only issue a JWT access token for an API when the request names it this way.
 */
export function getOpenIdResource(): string | undefined {
  return process.env.OPENID_RESOURCE?.trim() || undefined;
}

function getIssuerFromSource(source: OpenIdIssuerSource | null | undefined): string | undefined {
  if (source == null) return undefined;

  const issuer = source.iss || source.serverMetadata?.()?.issuer || source.issuer;
  return normalizeOpenIdIssuer(issuer);
}

function getStringClaim(claims: OpenIdEmailClaims, claim: string): string | undefined {
  const value = claims[claim];
  return typeof value === 'string' && value ? value : undefined;
}

export function getOpenIdIssuer(
  ...sources: Array<OpenIdIssuerSource | null | undefined>
): string | undefined {
  for (const source of sources) {
    const issuer = getIssuerFromSource(source);
    if (issuer) return issuer;
  }

  return normalizeOpenIdIssuer(process.env.OPENID_ISSUER);
}

function isLegacyOpenIdIssuer(openidIssuer: string | undefined): boolean {
  const loginIssuer = normalizeOpenIdIssuer(process.env.OPENID_ISSUER);
  return openidIssuer != null && loginIssuer != null && openidIssuer === loginIssuer;
}

function hasOpenIdLookupValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

function getElapsedSeconds(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
}

function getOpenIDUserLookupResult(resolution: OpenIdUserResolution): OpenIDUserLookupResult {
  if (resolution.error) return 'auth_failed';
  if (resolution.migration) return 'migration';
  if (resolution.user) return 'found';
  return 'not_found';
}

function getIssuerExactCondition(
  field: OpenIdLookupField,
  value: string | undefined,
  openidIssuer: string | undefined,
): QueryFilter<IUser> | null {
  if (!hasOpenIdLookupValue(value) || !openidIssuer) return null;
  return { [field]: value, openidIssuer };
}

function getLegacyIssuerConditions(
  field: OpenIdLookupField,
  value: string | undefined,
  openidIssuer: string | undefined,
): QueryFilter<IUser>[] {
  if (!hasOpenIdLookupValue(value) || !isLegacyOpenIdIssuer(openidIssuer)) return [];
  return LEGACY_ISSUER_FILTERS.map((issuerFilter) => ({
    [field]: value,
    openidIssuer: issuerFilter,
  }));
}

export function getIssuerBoundConditions(
  field: OpenIdLookupField,
  value: string | undefined,
  openidIssuer: string | undefined,
): QueryFilter<IUser>[] {
  const exactCondition = getIssuerExactCondition(field, value, openidIssuer);
  if (!exactCondition) return [];
  return [exactCondition, ...getLegacyIssuerConditions(field, value, openidIssuer)];
}

function getPrimaryLookupConditions(
  openidId: string | undefined,
  idOnTheSource: string | undefined,
  openidIssuer: string | undefined,
): QueryFilter<IUser>[] {
  const exactConditions = [
    getIssuerExactCondition('openidId', openidId, openidIssuer),
    getIssuerExactCondition('idOnTheSource', idOnTheSource, openidIssuer),
  ].filter((condition): condition is QueryFilter<IUser> => condition != null);

  return [
    ...exactConditions,
    ...getLegacyIssuerConditions('openidId', openidId, openidIssuer),
    ...getLegacyIssuerConditions('idOnTheSource', idOnTheSource, openidIssuer),
  ];
}

async function findFirstOpenIdUser(
  findUser: UserMethods['findUser'],
  conditions: QueryFilter<IUser>[],
): Promise<IUser | null> {
  for (const condition of conditions) {
    const user = await findUser(condition);
    if (user) return user;
  }

  return null;
}

export function isUserIssuerAllowed(user: IUser, openidIssuer: string | undefined): boolean {
  if (!openidIssuer) return true;

  const userIssuer = normalizeOpenIdIssuer(user.openidIssuer);
  if (userIssuer) return userIssuer === openidIssuer;

  return isLegacyOpenIdIssuer(openidIssuer);
}

function resolveIssuerBoundUser(
  user: IUser | null,
  normalizedIssuer: string | undefined,
  strategyName: string,
  context: string,
): OpenIdUserResolution | null {
  if (!user?.openidId) return null;

  if (!isUserIssuerAllowed(user, normalizedIssuer)) {
    logger.warn(
      `[${strategyName}] Rejected ${context} for ${user.email}: stored openidIssuer does not match token issuer`,
    );
    return { user: null, error: ErrorTypes.AUTH_FAILED, migration: false };
  }

  if (normalizedIssuer && !normalizeOpenIdIssuer(user.openidIssuer)) {
    user.openidIssuer = normalizedIssuer;
    return { user, error: null, migration: true };
  }

  return null;
}

/**
 * Resolves the OpenID user identifier claim, honoring OPENID_EMAIL_CLAIM before
 * email/preferred_username/upn fallbacks.
 */
export function getOpenIdEmail(
  claims: OpenIdEmailClaims | null | undefined,
  strategyName = 'openidStrategy',
): string | undefined {
  if (claims == null) return undefined;

  const claimKey = process.env.OPENID_EMAIL_CLAIM?.trim();
  if (claimKey) {
    const value = claims[claimKey];
    if (typeof value === 'string' && value) return value;
    if (value != null) {
      logger.warn(
        `[${strategyName}] OPENID_EMAIL_CLAIM="${claimKey}" resolved to a non-string value (type: ${typeof value}). Falling back to: email -> preferred_username -> upn.`,
      );
    } else {
      logger.warn(
        `[${strategyName}] OPENID_EMAIL_CLAIM="${claimKey}" not present in userinfo. Falling back to: email -> preferred_username -> upn.`,
      );
    }
  }

  return (
    getStringClaim(claims, 'email') ??
    getStringClaim(claims, 'preferred_username') ??
    getStringClaim(claims, 'upn')
  );
}

/** The standard verification claim applies only to the email in the same response. */
export function isOpenIdEmailVerified(
  email: string | undefined,
  claims: { email?: unknown; email_verified?: unknown } | null | undefined,
): boolean {
  return Boolean(email && claims?.email === email && claims.email_verified === true);
}

/** Keep the selected address and its verification evidence together for each carrier. */
export function getOpenIdEmailEvidence(
  claims: OpenIdEmailClaims | null | undefined,
  strategyName?: string,
  sources: Array<OpenIdEmailClaims | null | undefined> = [claims],
): { email?: string; emailVerified: boolean } {
  const email = getOpenIdEmail(claims, strategyName);
  return { email, emailVerified: sources.some((source) => isOpenIdEmailVerified(email, source)) };
}

/**
 * Finds or migrates a user for OpenID authentication
 * @returns user object (with migration fields if needed), error message, and whether migration is needed
 */
export async function findOpenIDUser({
  openidId,
  findUser,
  email,
  emailVerified,
  openidIssuer,
  idOnTheSource,
  strategyName = 'openid',
}: {
  openidId: string;
  findUser: UserMethods['findUser'];
  email?: string;
  emailVerified?: boolean;
  openidIssuer?: string;
  idOnTheSource?: string;
  strategyName?: string;
}): Promise<OpenIdUserResolution> {
  const lookupStartedAt = isMetricsConfigured() ? process.hrtime.bigint() : null;
  const finish = (resolution: OpenIdUserResolution): OpenIdUserResolution => {
    if (lookupStartedAt != null) {
      recordOpenIDUserLookup(
        getOpenIDUserLookupResult(resolution),
        getElapsedSeconds(lookupStartedAt),
      );
    }
    return resolution;
  };

  try {
    const normalizedIssuer = normalizeOpenIdIssuer(openidIssuer);
    const primaryConditions = getPrimaryLookupConditions(openidId, idOnTheSource, normalizedIssuer);

    let user: IUser | null = null;
    if (primaryConditions.length > 0) {
      user = await findFirstOpenIdUser(findUser, primaryConditions);
    }

    const primaryIssuerResolution = resolveIssuerBoundUser(
      user,
      normalizedIssuer,
      strategyName,
      'OpenID lookup',
    );
    if (primaryIssuerResolution) return finish(primaryIssuerResolution);

    if (!user && email && emailVerified === true && hasOpenIdLookupValue(openidId)) {
      user = await findUser({ email });
      // A normalized email match must not bind an address we cannot accept as a replacement.
      if (user && user.email !== email && !profileEmail(email)) {
        return finish({ user: null, error: ErrorTypes.AUTH_FAILED, migration: false });
      }
      logger.warn(
        `[${strategyName}] user ${user ? 'found' : 'not found'} with email: ${email} for openidId: ${openidId}`,
      );

      // If user found by email, check if they're allowed to use OpenID provider
      if (user && user.provider && user.provider !== 'openid') {
        logger.warn(
          `[${strategyName}] Attempted OpenID login by user ${user.email}, was registered with "${user.provider}" provider`,
        );
        return finish({ user: null, error: ErrorTypes.AUTH_FAILED, migration: false });
      }

      if (user?.openidId && user.openidId !== openidId) {
        logger.warn(
          `[${strategyName}] Rejected email fallback for ${user.email}: stored openidId does not match token sub`,
        );
        return finish({ user: null, error: ErrorTypes.AUTH_FAILED, migration: false });
      }

      const emailIssuerResolution = resolveIssuerBoundUser(
        user,
        normalizedIssuer,
        strategyName,
        'email fallback',
      );
      if (emailIssuerResolution) return finish(emailIssuerResolution);

      if (user && !user.openidId) {
        const expectedIssuer = normalizeOpenIdIssuer(user.openidIssuer);
        if (expectedIssuer && expectedIssuer !== normalizedIssuer) {
          return finish({ user: null, error: ErrorTypes.AUTH_FAILED, migration: false });
        }
        logger.info(
          `[${strategyName}] Preparing user ${user.email} for migration to OpenID with sub: ${openidId}`,
        );
        user.provider = 'openid';
        user.openidId = openidId;
        if (normalizedIssuer) user.openidIssuer = normalizedIssuer;
        return finish({ user, error: null, migration: true, needsEmailBinding: true });
      }
    }

    return finish({ user, error: null, migration: false });
  } catch (error) {
    if (lookupStartedAt != null) {
      recordOpenIDUserLookup('error', getElapsedSeconds(lookupStartedAt));
    }
    throw error;
  }
}

type OpenIdSubjectWriter = (
  userId: string,
  update: Record<string, string>,
  expected: Record<string, string | null | { $in: Array<string | null> }>,
) => Promise<object | null>;

/** Atomically claim a pre-provisioned account by verified email. */
export async function bindOpenIdEmailAccount(
  user: { _id: { toString(): string }; email?: string; tenantId?: string },
  openidId: string,
  openidIssuer: string | undefined,
  updateUser: OpenIdSubjectWriter,
): Promise<boolean> {
  if (!user.email || !hasOpenIdLookupValue(openidId)) {
    return false;
  }
  const bound = await updateUser(
    user._id.toString(),
    { provider: 'openid', openidId, ...(openidIssuer ? { openidIssuer } : {}) },
    {
      email: user.email,
      tenantId: user.tenantId ?? null,
      provider: { $in: [null, '', 'openid'] },
      openidId: { $in: [null, '', openidId] },
      openidIssuer: { $in: [null, '', openidIssuer ?? null] },
    },
  );
  return bound != null;
}

/** A resolved account can continue only after any required legacy binding commits. */
export async function confirmOpenIdEmailBinding(
  resolution: {
    user?: { _id: { toString(): string }; email?: string; tenantId?: string } | null;
    needsEmailBinding?: boolean;
  },
  openidId: string,
  openidIssuer: string | undefined,
  updateUser: OpenIdSubjectWriter,
): Promise<boolean> {
  if (!resolution.needsEmailBinding) {
    return true;
  }
  if (!resolution.user) {
    return false;
  }
  return bindOpenIdEmailAccount(
    resolution.user,
    openidId,
    normalizeOpenIdIssuer(openidIssuer),
    updateUser,
  );
}

export function openIdProfile(
  info: Record<string, unknown>,
  fields: { name?: string; username?: string },
): { name?: string; username: string } {
  const email = profileEmail(info.email) ? info.email : '';
  const claim = (key: string, separator?: string) =>
    key === 'email' ? email : profileText(info[key], separator);
  const name = fields.name
    ? claim(fields.name)
    : [profileText(info.given_name), profileText(info.family_name)].filter(Boolean).join(' ') ||
      profileText(info.username) ||
      email;
  const username = fields.username
    ? claim(fields.username, '_')
    : profileText(info.preferred_username, '_') || profileText(info.username, '_') || email;
  return { name: name || undefined, username };
}

export function openIdIdentity(
  sub: unknown,
  oid: unknown,
): { openidId: string; idOnTheSource?: string } {
  if (typeof sub !== 'string' || !sub.trim() || (oid != null && typeof oid !== 'string')) {
    throw new Error(ErrorTypes.AUTH_FAILED);
  }
  return { openidId: sub, idOnTheSource: oid || undefined };
}

/** When unusable verified mail leaves the saved address in place, admit both domains. */
export function openIdPolicyEmail(
  { email, emailVerified }: { email?: string; emailVerified: boolean },
  user: UserRecord | null,
  base: AppConfig,
  config: AppConfig,
): string | undefined {
  if (user && emailVerified && email && !profileEmail(email)) {
    if (
      !isEmailDomainAllowed(user.email, base?.registration?.allowedDomains) ||
      !isEmailDomainAllowed(email, config?.registration?.allowedDomains)
    ) {
      throw new Error(EMAIL_DOMAIN_NOT_ALLOWED);
    }
    return user.email;
  }
  return email;
}

/** Returns `user` carrying the current callback's claims, as every OpenID login refreshes them. */
export function applyOpenIDProfile<T extends UserRecord>(user: T, profile: OpenIDProfile): T {
  const updated = {
    ...user,
    provider: 'openid',
    openidId: profile.openidId,
    username: profile.username || user.username,
    name: profile.name || user.name,
    idOnTheSource: profile.idOnTheSource,
  };
  if (profile.openidIssuer) {
    updated.openidIssuer = profile.openidIssuer;
  }
  if (profile.emailVerified && profileEmail(profile.email) && profile.email !== user.email) {
    updated.email = profile.email;
    updated.emailVerified = profile.emailVerified;
  }
  return updated;
}

/**
 * Creates a first-login OpenID user, in the USER role, through `createUserOnce`, which admits it
 * under the USER role's config and under `claimedRole`'s, the role this login's claims move it
 * into, before creating it. It recovers a concurrent first login by repeating `findOpenIDUser`,
 * with its provider and issuer checks, once the winner finished provisioning the account,
 * admitting that account exactly as a found one (its own config and email-domain policy). The
 * recovered account is refreshed with this callback's claims like any account the lookup finds.
 * Returns the account with the config the login continues under, and whether this call
 * created it.
 */
export async function createOpenIDUser({
  lookup,
  profile,
  claimedRole,
  getAppConfig,
  getBalanceConfig,
  createUserIfAbsent,
  findBalanceByUser,
}: {
  lookup: Parameters<typeof findOpenIDUser>[0];
  profile: OpenIDProfile;
  claimedRole?: string;
  getAppConfig: GetAppConfig;
  getBalanceConfig: GetBalanceConfig;
  createUserIfAbsent: CreateUserIfAbsent;
  findBalanceByUser: FindBalanceByUser;
}): Promise<{ user: UserRecord; appConfig: AppConfig; created: boolean }> {
  if (!hasOpenIdLookupValue(profile.openidId) || !profileEmail(profile.email)) {
    throw new Error(ErrorTypes.AUTH_FAILED);
  }
  const result = await createUserOnce({
    strategyName: lookup.strategyName ?? 'openid',
    newUser: {
      provider: 'openid',
      role: SystemRoles.USER,
      openidId: profile.openidId,
      username: profile.username,
      email: profile.email,
      emailVerified: profile.emailVerified,
      name: profile.name,
      idOnTheSource: profile.idOnTheSource,
      openidIssuer: profile.openidIssuer,
    },
    email: profile.email,
    claimedRole,
    getAppConfig,
    getBalanceConfig,
    lookup: async () => {
      // Duplicate recovery can only authenticate the subject that won the insert.
      const result = await findOpenIDUser({ ...lookup, emailVerified: false });
      return result.user ? result : { user: null, error: ErrorTypes.AUTH_FAILED };
    },
    createUserIfAbsent,
    findBalanceByUser,
  });
  if (result.error !== null) throw new Error(result.error);
  return {
    user: result.created ? result.user : applyOpenIDProfile(result.user, profile),
    appConfig: result.appConfig,
    created: result.created,
  };
}
