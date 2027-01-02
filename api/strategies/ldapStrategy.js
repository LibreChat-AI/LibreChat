const fs = require('fs');
const { createRequire } = require('module');
const LdapStrategy = require('passport-ldapauth');
const { logger, getTenantId } = require('@librechat/data-schemas');
const { ErrorTypes } = require('librechat-data-provider');
const {
  isEnabled,
  findLdapUser,
  finishLdapLogin,
  createLdapVerify,
  getBalanceConfig,
  enableLdapUpgrade,
  provisionLdapUser,
  isLdapDomainAllowed,
  shouldVerifyLdapCertificate,
  resolvePreAuthAppConfig,
  resolveAppConfigForUser,
} = require('@librechat/api');
const accountIsBanned = require('~/cache/accountBan');
const {
  findUser,
  updateProviderUser: updateUser,
  countUsersForBootstrap,
  withUserBootstrapLock,
  findBalanceByUser,
  createUserIfAbsent,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

const {
  LDAP_URL,
  LDAP_BIND_DN,
  LDAP_BIND_CREDENTIALS,
  LDAP_USER_SEARCH_BASE,
  LDAP_SEARCH_FILTER,
  LDAP_CA_CERT_PATH,
  LDAP_FULL_NAME,
  LDAP_ID,
  LDAP_USERNAME,
  LDAP_EMAIL,
  LDAP_TLS_REJECT_UNAUTHORIZED,
  LDAP_STARTTLS,
} = process.env;

// Check required environment variables
if (!LDAP_URL || !LDAP_USER_SEARCH_BASE) {
  module.exports = null;
}

const searchAttributes = [
  'displayName',
  'mail',
  'uid',
  'cn',
  'name',
  'commonname',
  'givenName',
  'sn',
  'sAMAccountName',
];

if (LDAP_FULL_NAME) {
  searchAttributes.push(...LDAP_FULL_NAME.split(','));
}
if (LDAP_ID) {
  searchAttributes.push(LDAP_ID);
}
if (LDAP_USERNAME) {
  searchAttributes.push(LDAP_USERNAME);
}
if (LDAP_EMAIL) {
  searchAttributes.push(LDAP_EMAIL);
}
const startTLS = isEnabled(LDAP_STARTTLS);

const escapeLdap = (val) =>
  String(val).replace(/[\\*()\x00]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));

const ldapOptions = {
  server: {
    url: LDAP_URL,
    bindDN: LDAP_BIND_DN,
    bindCredentials: LDAP_BIND_CREDENTIALS,
    searchBase: LDAP_USER_SEARCH_BASE,
    searchAttributes: [...new Set(searchAttributes)],
    ...(LDAP_CA_CERT_PATH && {
      tlsOptions: {
        rejectUnauthorized: shouldVerifyLdapCertificate(LDAP_TLS_REJECT_UNAUTHORIZED),
        ca: (() => {
          try {
            return [fs.readFileSync(LDAP_CA_CERT_PATH)];
          } catch (err) {
            logger.error('[ldapStrategy]', 'Failed to read CA certificate', err);
            throw err;
          }
        })(),
      },
    }),
    ...enableLdapUpgrade(startTLS, createRequire(require.resolve('passport-ldapauth'))),
  },
  usernameField: 'email',
  passwordField: 'password',
};

const login = async (profile, ldapId, done) => {
  try {
    // Domain check before findUser for two-phase fast-fail (consistent with SAML/OpenID/social).
    // This means cross-provider users from blocked domains get 'Email domain not allowed'
    // instead of AUTH_FAILED — both deny access.
    const baseConfig = await resolvePreAuthAppConfig(getAppConfig);
    if (!isLdapDomainAllowed(profile, baseConfig?.registration?.allowedDomains)) {
      logger.error(`[LDAP Strategy] Authentication blocked - email domain not allowed`);
      return done(null, false, { message: 'Email domain not allowed' });
    }

    const found = await findLdapUser({ findUser, ldapId });
    if (found.error) {
      return done(null, false, { message: ErrorTypes.AUTH_FAILED });
    }

    if (found.user && (await accountIsBanned(found.user._id))) {
      return done(null, false, { message: ErrorTypes.AUTH_BANNED });
    }

    const appConfig = found.user
      ? await resolveAppConfigForUser(getAppConfig, found.user)
      : baseConfig;

    if (!isLdapDomainAllowed(profile, appConfig?.registration?.allowedDomains)) {
      logger.error(`[LDAP Strategy] Authentication blocked - email domain not allowed`);
      return done(null, false, { message: 'Email domain not allowed' });
    }

    const provisioned = await provisionLdapUser({
      user: found.user,
      ldapId,
      ...profile,
      baseConfig,
      appConfig,
      getBalanceConfig,
      getAppConfig,
      findUser,
      tenant: getTenantId,
      countUsersForBootstrap,
      withUserBootstrapLock,
      createUserIfAbsent,
      findBalanceByUser,
    });
    if (provisioned.error) {
      return done(null, false, { message: provisioned.error });
    }

    await finishLdapLogin(provisioned.user, profile, updateUser, done);
  } catch (err) {
    logger.error('[ldapStrategy]', err);
    done(err);
  }
};

const ldapLogin = new LdapStrategy(
  ldapOptions,
  createLdapVerify(login, {
    id: LDAP_ID,
    fullName: LDAP_FULL_NAME,
    username: LDAP_USERNAME,
    email: LDAP_EMAIL,
  }),
);

module.exports = ldapLogin;
