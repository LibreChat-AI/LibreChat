import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { AppConfig, UserRecord } from '@librechat/data-schemas';
import type {
  GetAppConfig,
  GetBalanceConfig,
  ProvisionedUser,
  FindUserByFields,
  FindBalanceByUser,
  CreateUserIfAbsent,
  LoginUserResolution,
} from './provision';
import { withBootstrapRole } from './bootstrap';
import { createUserOnce } from './provision';

/** Verify the directory certificate unless the operator explicitly opts out. */
export function shouldVerifyLdapCertificate(value?: string): boolean {
  return value?.trim().toLowerCase() !== 'false';
}

/** Attributes that can hold the account id, tried in order after the one `LDAP_ID` names. */
const LDAP_ID_ATTRIBUTES = ['uid', 'sAMAccountName', 'mail'];

/**
 * Reads the account id from the first attribute set on a directory entry, taking the first value
 * of a multi-valued attribute. Returns `null` when that is not a non-empty string.
 */
export function resolveLdapId(entry: Record<string, unknown>, configured?: string): string | null {
  const attributes = configured ? [configured, ...LDAP_ID_ATTRIBUTES] : LDAP_ID_ATTRIBUTES;
  const attribute = attributes.find((name) => entry[name]);
  const value = attribute && entry[attribute];
  const id: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof id === 'string' && id) {
    return id;
  }
  logger.error(
    `[ldapStrategy] Sign-in refused: no usable id in the directory entry (checked ${attributes.join(', ')}). Set LDAP_ID to an attribute that is unique and present on every entry.`,
  );
  return null;
}

type LdapDone = (error: unknown, user?: unknown, info?: { message: string }) => void;

/**
 * Builds the LDAP verify callback: `login` runs only for a directory entry with a usable account
 * id, and any other sign-in is refused before a lookup.
 */
export function createLdapVerify<T extends Record<string, unknown>>(
  login: (entry: T, ldapId: string, done: LdapDone) => Promise<void>,
  configured?: string,
) {
  return async (entry: T | null | undefined, done: LdapDone): Promise<void> => {
    if (!entry) {
      return done(null, false, { message: 'Invalid credentials' });
    }
    const ldapId = resolveLdapId(entry, configured);
    if (!ldapId) {
      return done(null, false, { message: ErrorTypes.AUTH_FAILED });
    }
    return login(entry, ldapId, done);
  };
}

/**
 * Finds the account an LDAP login continues as; one owned by another provider fails the login, and
 * so does an empty id, without a lookup.
 */
export async function findLdapUser({
  findUser,
  ldapId,
}: {
  findUser: FindUserByFields;
  ldapId: string;
}): Promise<LoginUserResolution> {
  if (typeof ldapId !== 'string' || !ldapId) {
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }
  const user = await findUser({ ldapId });
  if (user && user.provider !== 'ldap') {
    logger.info(`[ldapStrategy] User ${user._id} already exists with provider ${user.provider}`);
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }
  return { user, error: null };
}

/**
 * Resolves the account an LDAP login continues as, carrying the directory's values: LDAP manages
 * these users' identity, so provider, `ldapId`, email, username and name are overwritten on every
 * login. A found account continues under `appConfig`, its own config. Without an account, the
 * user is created through `createUserOnce` (the deployment's first user as ADMIN), which admits
 * it under that role's config, and an account a concurrent first login created is admitted like a
 * found account and refreshed the same way. Returns the account with the config the login
 * continues under.
 */
export async function provisionLdapUser({
  user,
  ldapId,
  email,
  username,
  name,
  appConfig,
  getAppConfig,
  getBalanceConfig,
  findUser,
  tenant,
  countUsersForBootstrap,
  withUserBootstrapLock,
  createUserIfAbsent,
  findBalanceByUser,
}: {
  user: UserRecord | null;
  ldapId: string;
  email: string;
  username: string;
  name: string;
  appConfig: AppConfig;
  getAppConfig: GetAppConfig;
  getBalanceConfig: GetBalanceConfig;
  findUser: FindUserByFields;
  tenant: () => string | undefined;
  countUsersForBootstrap: () => Promise<number>;
  withUserBootstrapLock: Parameters<typeof withBootstrapRole>[0]['lock'];
  createUserIfAbsent: CreateUserIfAbsent;
  findBalanceByUser: FindBalanceByUser;
}): Promise<ProvisionedUser> {
  let account = user;
  let accountConfig = appConfig;
  if (!account) {
    const result = await withBootstrapRole(
      {
        empty: !tenant() && (await countUsersForBootstrap()) === 0,
        count: countUsersForBootstrap,
        lock: withUserBootstrapLock,
        limits: appConfig.registration?.bootstrap,
      },
      (role, fence) =>
        createUserOnce({
          newUser: { provider: 'ldap', ldapId, username, email, emailVerified: true, name, role },
          email,
          getAppConfig,
          getBalanceConfig,
          strategyName: 'ldapStrategy',
          lookup: () => findLdapUser({ findUser, ldapId }),
          createUserIfAbsent: async (...args) => {
            await fence?.();
            return createUserIfAbsent(...args);
          },
          findBalanceByUser,
        }),
    );
    if (result.error !== null) return { user: null, error: result.error };
    account = result.user;
    accountConfig = result.appConfig;
  }

  const directoryValues = { provider: 'ldap', ldapId, email, username, name };
  return {
    user: Object.assign({}, account, directoryValues),
    appConfig: accountConfig,
    error: null,
  };
}
