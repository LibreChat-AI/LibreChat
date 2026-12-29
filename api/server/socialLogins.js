const passport = require('passport');
const session = require('express-session');
const { CacheKeys } = require('librechat-data-provider');
const {
  math,
  isEnabled,
  warnSessionProxy,
  shouldUseSecureCookie,
  registerOpenIdWithRetry,
  getConfiguredSocialLogins,
} = require('@librechat/api');
const { logger, DEFAULT_SESSION_EXPIRY } = require('@librechat/data-schemas');
const {
  openIdJwtLogin,
  facebookLogin,
  facebookAdminLogin,
  discordLogin,
  discordAdminLogin,
  setupOpenId,
  googleLogin,
  googleAdminLogin,
  githubLogin,
  githubAdminLogin,
  appleLogin,
  appleAdminLogin,
  setupSaml,
} = require('~/strategies');
const { getLogStores } = require('~/cache');

const DEFAULT_OPENID_REUSE_MAX_SESSION_AGE_MS = 15 * 60 * 1000;
const getSessionExpiry = () => math(process.env.SESSION_EXPIRY, DEFAULT_SESSION_EXPIRY);

const getOpenIdSessionExpiry = () => {
  const sessionExpiry = getSessionExpiry();
  if (!isEnabled(process.env.OPENID_REUSE_TOKENS)) {
    return sessionExpiry;
  }

  const reuseMaxSessionAge = math(
    process.env.OPENID_REUSE_MAX_SESSION_AGE_MS,
    DEFAULT_OPENID_REUSE_MAX_SESSION_AGE_MS,
  );
  return Math.max(sessionExpiry, reuseMaxSessionAge);
};

/**
 * Configures OpenID Connect for the application.
 * @param {Express.Application} app - The Express application instance.
 * @param {AppConfig} [appConfig] - Base app config, read for OpenID discovery retry settings.
 * @param {import('@librechat/api').OpenIdReadinessState} [openIdReadiness]
 * @returns {Promise<void>}
 */
async function configureOpenId(app, appConfig, openIdReadiness) {
  logger.info('Configuring OpenID Connect...');
  const sessionExpiry = getOpenIdSessionExpiry();
  const sessionOptions = {
    secret: process.env.OPENID_SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: getLogStores(CacheKeys.OPENID_SESSION),
    cookie: {
      maxAge: sessionExpiry,
      secure: shouldUseSecureCookie(),
    },
  };
  warnSessionProxy({
    secure: sessionOptions.cookie.secure,
    trustProxy: process.env.TRUST_PROXY,
    logger,
  });
  app.use(session(sessionOptions));
  app.use(passport.session());

  await registerOpenIdWithRetry({
    setupOpenId,
    registerJwtStrategy: (config) => passport.use('openidJwt', openIdJwtLogin(config)),
    reuseTokens: isEnabled(process.env.OPENID_REUSE_TOKENS),
    discovery: appConfig?.registration?.openidDiscovery,
    env: {
      startupAttempts: process.env.OPENID_DISCOVERY_RETRY_ATTEMPTS,
      retryDelayMs: process.env.OPENID_DISCOVERY_RETRY_DELAY_MS,
    },
    onRegistrationReady: openIdReadiness?.markReady,
  });
}

/**
 *
 * @param {Express.Application} app
 * @param {AppConfig} [appConfig] - Base app config, read for the social login state lifetime.
 * @param {import('@librechat/api').OpenIdReadinessState} [openIdReadiness]
 */
const configureSocialLogins = async (app, appConfig, openIdReadiness) => {
  logger.info('Configuring social logins...');
  const stateOptions = {
    secret: process.env.JWT_SECRET,
    secureCookie: shouldUseSecureCookie(),
    maxAgeMs: appConfig?.registration?.oauthStateTtlMs,
  };

  const providers = getConfiguredSocialLogins(process.env);

  if (providers.google) {
    passport.use(googleLogin(stateOptions));
    passport.use('googleAdmin', googleAdminLogin());
  }
  if (providers.facebook) {
    passport.use(facebookLogin(stateOptions));
    passport.use('facebookAdmin', facebookAdminLogin());
  }
  if (providers.github) {
    passport.use(githubLogin(stateOptions));
    passport.use('githubAdmin', githubAdminLogin());
  }
  if (providers.discord) {
    passport.use(discordLogin(stateOptions));
    passport.use('discordAdmin', discordAdminLogin());
  }
  if (providers.apple) {
    passport.use(appleLogin(stateOptions));
    passport.use('appleAdmin', appleAdminLogin());
  }
  if (providers.openid) {
    await configureOpenId(app, appConfig, openIdReadiness);
  }
  if (providers.saml) {
    logger.info('Configuring SAML Connect...');
    const sessionExpiry = getSessionExpiry();
    const sessionOptions = {
      secret: process.env.SAML_SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      store: getLogStores(CacheKeys.SAML_SESSION),
      cookie: {
        maxAge: sessionExpiry,
        secure: shouldUseSecureCookie(),
      },
    };
    app.use(session(sessionOptions));
    app.use(passport.session());
    setupSaml(appConfig?.registration?.samlPendingRequests);

    logger.info('SAML Connect configured.');
  }
};

module.exports = configureSocialLogins;
