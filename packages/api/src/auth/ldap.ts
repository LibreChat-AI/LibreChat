import { createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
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
import { EMAIL_DOMAIN_NOT_ALLOWED, isEmailDomainAllowed } from './domain';
import { first, profileEmail, profileText } from './profile';
import { withBootstrapRole } from './bootstrap';
import { createUserOnce } from './provision';
import { isEnabled } from '~/utils';

const LOCAL_LDAP_IPS = new BlockList();
LOCAL_LDAP_IPS.addSubnet('127.0.0.0', 8);
LOCAL_LDAP_IPS.addAddress('::1', 'ipv6');
LOCAL_LDAP_IPS.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

export const LDAP_UNENCRYPTED_URL_WARNING =
  '[ldap] LDAP_URL configures an unencrypted ldap:// connection to a non-local host without LDAP_STARTTLS=true. Use ldaps:// or enable LDAP_STARTTLS=true to protect directory credentials in transit.';

/** Whether `hostname` names this machine (empty host, `localhost`, `127.0.0.0/8`, or `::1`). */
export function isLocalLdapHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === '' || host === 'localhost' || host === 'localhost.') {
    return true;
  }
  const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const family = isIP(literal);
  if (family === 4) {
    return LOCAL_LDAP_IPS.check(literal, 'ipv4');
  }
  if (family === 6) {
    return LOCAL_LDAP_IPS.check(literal, 'ipv6');
  }
  return false;
}

/**
 * Whether any address in `rawUrl` uses `ldap://` to a non-local host while StartTLS is off.
 * Multiple addresses separated by whitespace or commas are each checked.
 */
export function hasUnencryptedLdapUrl(
  rawUrl: string | undefined,
  startTLS?: string | boolean,
): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return false;
  }
  if (typeof startTLS === 'boolean' ? startTLS : isEnabled(startTLS)) {
    return false;
  }
  const entries = trimmed.split(/\s*,\s*(?=[a-z][a-z0-9+.-]*:\/\/)|\s+/i);
  for (const raw of entries) {
    const entry = raw.replace(/^,+|,+$/g, '');
    if (!entry) {
      continue;
    }
    try {
      const parsed = new URL(entry);
      if (parsed.protocol === 'ldap:' && !isLocalLdapHost(parsed.hostname)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

/** Warns at startup when LDAP is configured with a non-local `ldap://` URL and StartTLS is off. */
export function checkLdapTransport(env: NodeJS.ProcessEnv = process.env): void {
  if (hasUnencryptedLdapUrl(env.LDAP_URL, env.LDAP_STARTTLS)) {
    logger.warn(LDAP_UNENCRYPTED_URL_WARNING);
  }
}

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

function idAddress(ldapId: string): string {
  // ldapjs supplies ;binary attributes as base64. Preserve the exact lookup key, including case.
  return createHash('sha256').update(ldapId).digest('hex') + '@ldap.local';
}

export function ldapProfile(
  entry: Record<string, unknown>,
  ldapId: string,
  fields: { fullName?: string; username?: string; email?: string },
): { name?: string; username: string; email: string; generated: boolean } {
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
  const address = first(entry.mail);
  const configured = fields.email && first(entry[fields.email]);
  const mail = configured || address;
  const username =
    (fields.username && profileText(first(entry[fields.username]))) ||
    profileText(first(entry.givenName)) ||
    (profileEmail(mail) && typeof address === 'string' ? address : '');
  if (mail != null) {
    // Keep the supplied domain for policy checks. Only an ID match can use stored mail.
    return {
      name: name || undefined,
      username,
      email: typeof mail === 'string' ? mail : '',
      generated: false,
    };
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

/** Defer a missing domain until the ID lookup selects the saved or generated address. */
export function isLdapDomainAllowed(
  profile: ReturnType<typeof ldapProfile>,
  domains?: string[],
): boolean {
  return (
    profile.generated ||
    !profile.email.includes('@') ||
    isEmailDomainAllowed(profile.email, domains)
  );
}

type LdapDone = (error: unknown, user?: unknown, info?: { message: string }) => void;

let warnedMissingEmail = false;

/**
 * Builds the LDAP verify callback: `login` runs only for a directory entry with a usable account
 * id, and any other sign-in is refused before a lookup.
 */
export function createLdapVerify(
  login: (profile: ReturnType<typeof ldapProfile>, ldapId: string, done: LdapDone) => Promise<void>,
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
    if (profile.generated && !warnedMissingEmail) {
      warnedMissingEmail = true;
      const attributes = Object.keys(entry);
      const emailAttr = fields.email?.trim() || 'not set';
      logger.warn(
        `[ldapStrategy] Directory entry has no email attribute (LDAP_EMAIL=${emailAttr}; available attributes: ${attributes.length > 0 ? attributes.join(', ') : 'none'}). Using fallback address.`,
      );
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
 * these users' identity, but only usable directory mail replaces an existing address.
 * A found account continues under `appConfig`, its own config. Without an account, the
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
  baseConfig,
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
  baseConfig?: AppConfig;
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
  const usable = profileEmail(email);
  if (!account) {
    if (!usable) return { user: null, error: ErrorTypes.AUTH_FAILED };
    if (generated && !isEmailDomainAllowed(email, baseConfig?.registration?.allowedDomains)) {
      return { user: null, error: EMAIL_DOMAIN_NOT_ALLOWED };
    }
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

  if (generated || !usable) {
    email = account.email;
    if (!email) return { user: null, error: ErrorTypes.AUTH_FAILED };
    if (
      !isEmailDomainAllowed(email, baseConfig?.registration?.allowedDomains) ||
      !isEmailDomainAllowed(email, accountConfig?.registration?.allowedDomains)
    ) {
      return { user: null, error: EMAIL_DOMAIN_NOT_ALLOWED };
    }
  }
  username ||= account.username ?? '';
  const directoryValues = { provider: 'ldap', ldapId, email, username, name };
  return {
    user: Object.assign({}, account, directoryValues),
    appConfig: accountConfig,
    error: null,
  };
}

/** Leave stored addresses untouched when the directory supplies no usable replacement. */
export async function finishLdapLogin(
  account: UserRecord,
  profile: ReturnType<typeof ldapProfile>,
  update: (
    id: string,
    fields: Partial<UserRecord>,
    guard: { provider: string; ldapId: string },
  ) => Promise<UserRecord | null>,
  done: LdapDone,
): Promise<void> {
  const { _id, provider, ldapId, email, username, name } = account;
  if (!ldapId) return done(null, false, { message: ErrorTypes.AUTH_FAILED });
  const fields = { provider, ldapId, username, name };
  const sync = !profile.generated && profileEmail(profile.email);
  let user: UserRecord | null;
  try {
    user = await update(_id.toString(), sync ? { ...fields, email } : fields, {
      provider: 'ldap',
      ldapId,
    });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 11000)) throw error;
    return done(null, false, { message: ErrorTypes.AUTH_FAILED });
  }
  // The domain checks applied to the address we read, which may have changed during login.
  if (!user || (!sync && user.email !== email)) {
    return done(null, false, { message: ErrorTypes.AUTH_FAILED });
  }
  done(null, user);
}
