import { createHash } from 'node:crypto';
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
import { profileEmail, profileText } from './profile';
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
  // The ID must stay pinned to the first value even when later values are usable.
  const id: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof id === 'string' && id.trim()) {
    return id;
  }
  logger.error(
    `[ldapStrategy] Sign-in refused: no usable id in the directory entry (checked ${attributes.join(', ')}). Set LDAP_ID to an attribute that is unique and present on every entry.`,
  );
  return null;
}

function first(value: unknown): unknown {
  const present = (item: unknown) =>
    item != null && (typeof item !== 'string' || item.trim() !== '');
  if (Array.isArray(value)) return value.find(present);
  return present(value) ? value : undefined;
}

function idAddress(ldapId: string): string {
  // ldapjs supplies ;binary attributes as base64. Preserve the exact lookup key, including case.
  return createHash('sha256').update(ldapId).digest('hex') + '@ldap.local';
}

export function ldapProfile(
  entry: Record<string, unknown>,
  ldapId: string,
  fields: { fullName?: string; username?: string; email?: string },
): { name?: string; username: string; email: string; generated: boolean } | null {
  const name = fields.fullName
    ? fields.fullName
        .split(',')
        .map((field) => profileText(entry[field.trim()]))
        .filter(Boolean)
        .join(' ')
    : profileText(entry.cn) ||
      profileText(entry.name) ||
      profileText(entry.commonname) ||
      profileText(entry.displayName);
  const username =
    (fields.username && profileText(first(entry[fields.username]))) ||
    profileText(first(entry.givenName)) ||
    profileText(first(entry.mail));
  const configured = fields.email && first(entry[fields.email]);
  const mail = configured || first(entry.mail);
  if (mail != null) {
    return profileEmail(mail)
      ? { name: name || undefined, username, email: mail, generated: false }
      : null;
  }

  const usable =
    username.length <= 64 &&
    !/^[a-f0-9]{64}$/i.test(username) &&
    username.split('.').every((part) => /^[a-z0-9_+'-]+$/i.test(part));
  return {
    name: name || undefined,
    username,
    email: usable ? username + '@ldap.local' : idAddress(ldapId),
    generated: true,
  };
}

type LdapDone = (error: unknown, user?: unknown, info?: { message: string }) => void;

/**
 * Builds the LDAP verify callback: `login` runs only for a directory entry with a usable account
 * id, and any other sign-in is refused before a lookup.
 */
export function createLdapVerify(
  login: (
    profile: NonNullable<ReturnType<typeof ldapProfile>>,
    ldapId: string,
    done: LdapDone,
  ) => Promise<void>,
  fields: Parameters<typeof ldapProfile>[2] & { id?: string },
) {
  return async (
    entry: Record<string, unknown> | null | undefined,
    done: LdapDone,
  ): Promise<void> => {
    if (!entry) {
      return done(null, false, { message: 'Invalid credentials' });
    }
    const ldapId = resolveLdapId(entry, fields.id);
    if (!ldapId) {
      return done(null, false, { message: ErrorTypes.AUTH_FAILED });
    }
    const profile = ldapProfile(entry, ldapId, fields);
    if (!profile) {
      return done(null, false, { message: ErrorTypes.AUTH_FAILED });
    }
    return login(profile, ldapId, done);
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
  if (typeof ldapId !== 'string' || !ldapId.trim()) {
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
  generated,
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
  name?: string;
  generated?: boolean;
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
          lookup: async () => {
            const found = await findLdapUser({ findUser, ldapId });
            return found.user ? found : { user: null, error: ErrorTypes.AUTH_FAILED };
          },
          createUserIfAbsent: async (data, balance) => {
            await fence?.();
            const created = await createUserIfAbsent(data, balance);
            if (created.ok || !generated || email === idAddress(ldapId)) return created;
            // Let the unique index arbitrate simultaneous first logins with the same username.
            // Both candidates have the same domain and are subject to the same policy.
            await fence?.();
            return createUserIfAbsent({ ...data, email: idAddress(ldapId) }, balance);
          },
          findBalanceByUser,
        }),
    );
    if (result.error !== null) return { user: null, error: result.error };
    account = result.user;
    accountConfig = result.appConfig;
  }

  if (generated && account.email?.endsWith('@ldap.local')) {
    email = account.email;
  }
  const directoryValues = { provider: 'ldap', ldapId, email, username, name };
  return {
    user: Object.assign({}, account, directoryValues),
    appConfig: accountConfig,
    error: null,
  };
}

/** A returning user may lose their mail attribute after another user claimed the username address. */
export async function finishLdapLogin(
  account: UserRecord,
  generated: boolean,
  update: (id: string, fields: Partial<UserRecord>) => Promise<UserRecord | null>,
  done: LdapDone,
): Promise<void> {
  const { _id, provider, ldapId, email, username, name } = account;
  if (!ldapId) return done(null, false, { message: ErrorTypes.AUTH_FAILED });
  const save = async (address: string, retry: boolean): Promise<UserRecord | null> => {
    try {
      return await update(_id.toString(), { provider, ldapId, email: address, username, name });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 11000)) throw error;
      if (!retry || address === idAddress(ldapId)) return null;
      return save(idAddress(ldapId), false);
    }
  };
  const user = await save(email, generated);
  if (!user) return done(null, false, { message: ErrorTypes.AUTH_FAILED });
  done(null, user);
}
