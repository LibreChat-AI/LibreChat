const fs = require('fs');
const { createRequire } = require('module');
const LdapStrategy = require('passport-ldapauth');
const { logger, getTenantId } = require('@librechat/data-schemas');
const { ErrorTypes } = require('librechat-data-provider');
const {
  isEnabled,
  findLdapUser,
  addLdapUpgrade,
  createLdapVerify,
  getBalanceConfig,
  provisionLdapUser,
  isEmailDomainAllowed,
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
const rejectUnauthorized = isEnabled(LDAP_TLS_REJECT_UNAUTHORIZED);
const startTLS = isEnabled(LDAP_STARTTLS);

if (startTLS) {
  /** The copy `passport-ldapauth` itself loads. */
  addLdapUpgrade(createRequire(require.resolve('passport-ldapauth'))('ldapauth-fork'));
}

const ldapOptions = {
  server: {
    url: LDAP_URL,
    bindDN: LDAP_BIND_DN,
    bindCredentials: LDAP_BIND_CREDENTIALS,
    searchBase: LDAP_USER_SEARCH_BASE,
    searchFilter: LDAP_SEARCH_FILTER || 'mail={{username}}',
    searchAttributes: [...new Set(searchAttributes)],
    ...(LDAP_CA_CERT_PATH && {
      tlsOptions: {
        rejectUnauthorized,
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
    ...(startTLS && { upgrade: true }),
  },
  usernameField: 'email',
  passwordField: 'password',
};

const login = async (userinfo, ldapId, done) => {
  try {
    const fullNameAttributes = LDAP_FULL_NAME && LDAP_FULL_NAME.split(',');
    const fullName =
      fullNameAttributes && fullNameAttributes.length > 0
        ? fullNameAttributes.map((attr) => userinfo[attr]).join(' ')
        : userinfo.cn || userinfo.name || userinfo.commonname || userinfo.displayName;

    const username =
      (LDAP_USERNAME && userinfo[LDAP_USERNAME]) || userinfo.givenName || userinfo.mail;

    let mail = (LDAP_EMAIL && userinfo[LDAP_EMAIL]) || userinfo.mail || username + '@ldap.local';
    mail = Array.isArray(mail) ? mail[0] : mail;

    if (!userinfo.mail && !(LDAP_EMAIL && userinfo[LDAP_EMAIL])) {
      logger.warn(
        '[ldapStrategy]',
        `No valid email attribute found in LDAP userinfo. Using fallback email: ${username}@ldap.local`,
        `LDAP_EMAIL env var: ${LDAP_EMAIL || 'not set'}`,
        `Available userinfo attributes: ${Object.keys(userinfo).join(', ')}`,
        'Full userinfo:',
        JSON.stringify(userinfo, null, 2),
      );
    }

    // Domain check before findUser for two-phase fast-fail (consistent with SAML/OpenID/social).
    // This means cross-provider users from blocked domains get 'Email domain not allowed'
    // instead of AUTH_FAILED — both deny access.
    const baseConfig = await resolvePreAuthAppConfig(getAppConfig);
    if (!isEmailDomainAllowed(mail, baseConfig?.registration?.allowedDomains)) {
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

    if (!isEmailDomainAllowed(mail, appConfig?.registration?.allowedDomains)) {
      logger.error(`[LDAP Strategy] Authentication blocked - email domain not allowed`);
      return done(null, false, { message: 'Email domain not allowed' });
    }

    const provisioned = await provisionLdapUser({
      user: found.user,
      ldapId,
      email: mail,
      username,
      name: fullName,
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

    const { _id, provider, email, username: savedUsername, name } = provisioned.user;
    const user = await updateUser(_id, { provider, ldapId, email, username: savedUsername, name });
    done(null, user);
  } catch (err) {
    logger.error('[ldapStrategy]', err);
    done(err);
  }
};

const ldapLogin = new LdapStrategy(ldapOptions, createLdapVerify(login, LDAP_ID));

module.exports = ldapLogin;
