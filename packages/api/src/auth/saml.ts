import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_OAUTH_STATE_TTL_MS, ErrorTypes } from 'librechat-data-provider';
import type { AppConfig, UserRecord } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { Keyv } from 'keyv';
import type {
  GetAppConfig,
  GetBalanceConfig,
  ProvisionedUser,
  FindUserByFields,
  FindBalanceByUser,
  CreateUserIfAbsent,
  LoginUserResolution,
} from './provision';
import { first, profileEmail, profileText } from './profile';
import { createOAuthStateStore } from '~/oauth/state';
import { consumeCacheEntry } from '~/cache/consume';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { isEmailDomainAllowed } from './domain';
import { createUserOnce } from './provision';

const MAX_LOCAL_REQUESTS = 10_000;

export function resolveSamlCallback(server?: string, callback?: string): string | undefined {
  if (!server || !callback?.startsWith('/')) {
    return callback;
  }
  return getOAuthCallbackUrl(server, callback);
}

type SamlStrategy = 'saml' | 'samlAdmin';
type SamlRequest = Request & { oauthState?: string };
type SamlRelay = { provider: SamlStrategy; state: string };

const relay = new AsyncLocalStorage<SamlRelay>();

/** Carry the browser-verified RelayState through Passport's request-independent cache hooks. */
export function createSamlRelayBinding(
  provider: SamlStrategy,
  options: () => { secret: string; secureCookie: boolean },
): {
  start: RequestHandler;
  verify: (failureRedirect: string) => RequestHandler;
} {
  const store = (req: Request) => {
    const settings = options();
    const secure = settings.secureCookie || req.secure;
    return createOAuthStateStore({
      provider,
      secret: settings.secret,
      secureCookie: secure,
      crossSiteCallback: secure,
    });
  };
  return {
    start(req: SamlRequest, _res, next) {
      store(req).store(req, (error, state) => {
        if (error || !state) return next(error ?? new Error('SAML request state unavailable'));
        req.oauthState = state;
        relay.run({ provider, state }, next);
      });
    },
    verify: (failureRedirect) => (req: SamlRequest, res, next) => {
      const state = req.body?.RelayState;
      if (typeof state !== 'string') {
        res.redirect(failureRedirect);
        return;
      }
      store(req).verify(req, state, (error, verified) => {
        if (error) return next(error);
        if (!verified) {
          res.redirect(failureRedirect);
          return;
        }
        req.oauthState = state;
        relay.run({ provider, state }, next);
      });
    },
  };
}

const signedAssertion = z.object({
  Assertion: z.object({
    Subject: z.array(
      z.object({
        SubjectConfirmation: z.array(
          z.object({
            SubjectConfirmationData: z.array(
              z.object({
                $: z.object({
                  InResponseTo: z.string().optional(),
                  NotBefore: z.string().optional(),
                  NotOnOrAfter: z.string().optional(),
                }),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
});

/** Request IDs are shared across replicas but never across the app and admin strategies. */
export function createSamlRequestStore(
  cache: Keyv,
  strategy: SamlStrategy,
  maxLocalRequests: number = MAX_LOCAL_REQUESTS,
) {
  const key = (id: string) => {
    const binding = relay.getStore();
    return binding?.provider === strategy ? `${strategy}:${binding.state}:${id}` : undefined;
  };
  return {
    cacheProvider: {
      async saveAsync(id: string, value: string): Promise<{ value: string; createdAt: number }> {
        const createdAt = Date.now();
        const entry = key(id);
        if (!entry || !(await cache.set(entry, value, DEFAULT_OAUTH_STATE_TTL_MS))) {
          throw new Error('SAML request could not be stored');
        }
        // The in-memory adapter only removes expired entries when they are read.
        const store = cache.store;
        if (store instanceof Map && store.size > maxLocalRequests) {
          store.delete(store.keys().next().value);
        }
        return { value, createdAt };
      },
      async getAsync(id: string): Promise<string | null> {
        const entry = key(id);
        return entry ? ((await cache.get<string>(entry)) ?? null) : null;
      },
      // Node-SAML also calls remove during validation and failure cleanup. Keep the
      // short-lived entry until the verified assertion claims it at the app boundary.
      async removeAsync(): Promise<null> {
        return null;
      },
    },
    async accept(profile: {
      inResponseTo?: unknown;
      getAssertion?: () => unknown;
    }): Promise<boolean> {
      const id = profile.inResponseTo;
      if (typeof id !== 'string' || !id) return false;
      const assertion = signedAssertion.safeParse(profile.getAssertion?.());
      const now = Date.now();
      const confirmation = assertion.success
        ? assertion.data.Assertion.Subject[0]?.SubjectConfirmation.find((item) => {
            const data = item.SubjectConfirmationData[0]?.$;
            return (
              data &&
              (data.NotBefore === undefined || Date.parse(data.NotBefore) <= now) &&
              (data.NotOnOrAfter === undefined || Date.parse(data.NotOnOrAfter) > now)
            );
          })
        : undefined;
      if (confirmation?.SubjectConfirmationData[0]?.$.InResponseTo !== id) return false;
      const entry = key(id);
      return entry != null && (await consumeCacheEntry<string>(cache, entry)) != null;
    },
  };
}

type SamlProfile = { inResponseTo?: unknown; getAssertion?: () => unknown };
type SamlDone = (error: unknown, user?: UserRecord | false, info?: { message: string }) => void;
type SamlVerify = (profile: SamlProfile, done: SamlDone) => Promise<void>;

/** Require a verified, one-time login before the provisioning callback can run. */
export function withSamlRequestCorrelation(
  store: Pick<ReturnType<typeof createSamlRequestStore>, 'accept'>,
  verify: SamlVerify,
): SamlVerify {
  return async (profile, done) => {
    try {
      if (!(await store.accept(profile))) {
        return done(null, false, { message: ErrorTypes.AUTH_FAILED });
      }
    } catch (error) {
      done(error);
      return;
    }
    await verify(profile, done);
  };
}

export const TRANSIENT_SAML_NAME_ID_FORMAT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';

export type SamlSubjectError = 'missing_name_id' | 'transient_name_id' | 'issuer_mismatch';

export interface SamlSubjectProfile {
  nameID?: string;
  nameIDFormat?: string;
  issuer?: string;
}

export type SamlSubjectResolution =
  | { nameID: string; error?: never }
  | { nameID?: never; error: SamlSubjectError };

export function resolveSamlSubject(
  profile: SamlSubjectProfile | null | undefined,
  expectedIssuer?: string,
): SamlSubjectResolution {
  const nameID = profile?.nameID;
  if (typeof nameID !== 'string' || nameID.trim().length === 0) {
    return { error: 'missing_name_id' };
  }

  if (profile?.nameIDFormat === TRANSIENT_SAML_NAME_ID_FORMAT) {
    return { error: 'transient_name_id' };
  }

  const normalizedExpectedIssuer = expectedIssuer?.trim();
  const issuer = typeof profile?.issuer === 'string' ? profile.issuer.trim() : '';
  if (normalizedExpectedIssuer && issuer !== normalizedExpectedIssuer) {
    return { error: 'issuer_mismatch' };
  }

  return { nameID };
}

/**
 * Reads the profile claims. `email` is empty unless the claim holds one usable address; a claim
 * that is present but unusable sets `rejected` to the addresses in it that name a domain.
 */
export function samlProfile(
  profile: Record<string, unknown>,
  fields: { name?: string; given?: string; family?: string; username?: string; email?: string },
): { name?: string; username: string; email: string; rejected?: string[] } {
  const claim = (key: string | undefined, fallback: string) =>
    (key ? profile[key] : undefined) ?? profile[fallback];
  const address = claim(fields.email, 'email');
  // SAML may bind an existing account by email. Never pick between competing addresses.
  const value =
    Array.isArray(address) && address.every((item) => item === address[0]) ? address[0] : address;
  const email = profileEmail(value) ? value : '';
  const rejected =
    email || first(address) === undefined
      ? undefined
      : [address]
          .flat()
          .filter((item): item is string => typeof item === 'string' && item.includes('@'));
  const given = claim(fields.given, 'given_name');
  const family = claim(fields.family, 'family_name');
  const login = claim(fields.username, 'username');
  const name = fields.name
    ? profileText(profile[fields.name])
    : [profileText(given), profileText(family)].filter(Boolean).join(' ') ||
      profileText(login) ||
      email;
  return {
    email,
    name: name || undefined,
    username: profileText(login, '_') || profileText(given, '_') || email,
    rejected,
  };
}

/**
 * Whether every config's domain list admits the login. The claim decides, and a missing one fails
 * a list. An unusable claim leaves the saved address in place, so both have to pass; without
 * `user` the saved address is still to be checked once the NameID lookup selects an account.
 */
export function isSamlDomainAllowed(
  { email, rejected }: Pick<ReturnType<typeof samlProfile>, 'email' | 'rejected'>,
  user: UserRecord | null,
  ...configs: AppConfig[]
): boolean {
  let addresses = [email];
  if (rejected) addresses = user ? [...rejected, user.email] : rejected;
  return configs.every((config) =>
    addresses.every((address) =>
      isEmailDomainAllowed(address, config?.registration?.allowedDomains),
    ),
  );
}

/**
 * Finds the account a SAML login continues as: by NameID, then by email. An account owned by
 * another provider or bound to a different NameID fails the login.
 */
export async function findSamlUser({
  findUser,
  nameID,
  email,
}: {
  findUser: FindUserByFields;
  nameID: string;
  email: string;
}): Promise<LoginUserResolution> {
  let user = await findUser({ samlId: nameID });
  logger.info(`[samlStrategy] User ${user ? 'found' : 'not found'} by SAML identity`);

  if (!user && !email) {
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }
  if (!user) {
    user = await findUser({ email });
    logger.info(`[samlStrategy] User ${user ? 'found' : 'not found'} by SAML email claim`);
  }

  if (user && user.provider !== 'saml') {
    logger.info(`[samlStrategy] SAML login conflicts with existing provider: ${user.provider}`);
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }

  if (user?.samlId && user.samlId !== nameID) {
    logger.warn('[samlStrategy] Refused SAML login with a different NameID');
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }

  return { user, error: null };
}

/**
 * Resolves the account a SAML login continues as once the strategy's policy checks pass. A
 * found account claims this login's NameID and profile atomically and continues under
 * `appConfig`, its own config; without one, the user is created through `createUserOnce`, which
 * admits it under the USER role's config, and an account a concurrent first login created is
 * admitted like a found account and claimed the same way. Returns the account with the config
 * the login continues under.
 */
export async function provisionSamlUser({
  user,
  nameID,
  email,
  username,
  name,
  appConfig,
  getAppConfig,
  getBalanceConfig,
  findUser,
  createUserIfAbsent,
  findBalanceByUser,
  claimSamlIdentity,
}: {
  user: UserRecord | null;
  nameID: string;
  email: string;
  username: string;
  name: string;
  appConfig: AppConfig;
  getAppConfig: GetAppConfig;
  getBalanceConfig: GetBalanceConfig;
  findUser: FindUserByFields;
  createUserIfAbsent: CreateUserIfAbsent;
  findBalanceByUser: FindBalanceByUser;
  claimSamlIdentity: (
    userId: string,
    samlId: string,
    profile: { username?: string; name?: string },
  ) => Promise<UserRecord | null>;
}): Promise<ProvisionedUser> {
  let account = user;
  let accountConfig = appConfig;
  if (!account) {
    const result = await createUserOnce({
      newUser: { provider: 'saml', samlId: nameID, username, email, emailVerified: true, name },
      email,
      getAppConfig,
      getBalanceConfig,
      strategyName: 'samlStrategy',
      lookup: () => findSamlUser({ findUser, nameID, email }),
      createUserIfAbsent,
      findBalanceByUser,
    });
    if (result.error !== null) return { user: null, error: result.error };
    if (result.created) return { user: result.user, appConfig: result.appConfig, error: null };
    account = result.user;
    accountConfig = result.appConfig;
  }

  const claimed = await claimSamlIdentity(account._id.toString(), nameID, {
    ...(username ? { username } : {}),
    ...(account.nameUserSet ? {} : { name }),
  });
  if (!claimed) {
    logger.warn('[samlStrategy] Refused a concurrent SAML identity binding');
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }
  return { user: claimed, appConfig: accountConfig, error: null };
}
