// file deepcode ignore NoRateLimitingForLogin: Rate limiting is handled by the `loginLimiter` middleware
const express = require('express');
const { samlRelay } = require('~/strategies/samlStrategy');
const passport = require('passport');
const { randomState } = require('openid-client');
const { logger } = require('@librechat/data-schemas');
const { ErrorTypes } = require('librechat-data-provider');
const {
  TENANT_CONTEXT_REQUIRED,
  createOAuthErrorHandler,
  createPreAuthTenantGuard,
  requirePreAuthTenantContext,
  createOpenIDCallbackAuthenticator,
  createSetBalanceConfig,
} = require('@librechat/api');
const {
  checkDomainAllowed,
  loginLimiter,
  logHeaders,
  markOAuthNavigation,
  backchannelLogoutLimiter,
} = require('~/server/middleware');
const { createOAuthHandler } = require('~/server/controllers/auth/oauth');
const { findBalanceByUser, upsertBalanceFields } = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const {
  requireBackchannelLogoutEnabled,
  parseBackchannelLogoutBody,
  handleBackchannelLogout,
} = require('~/server/services/OpenIDBackchannelLogout');

const setBalanceConfig = createSetBalanceConfig({
  getAppConfig,
  findBalanceByUser,
  upsertBalanceFields,
});

const router = express.Router();

const domains = {
  client: process.env.DOMAIN_CLIENT,
  server: process.env.DOMAIN_SERVER,
};

const authFailureRedirectOptions = {
  clientDomain: domains.client,
  authFailedError: ErrorTypes.AUTH_FAILED,
};

router.use(logHeaders);
router.use(markOAuthNavigation);

/** OIDC Back-Channel Logout 1.0: runs as the system, not any tenant or user. Registered before
 *  loginLimiter so the IdP's few delivery IPs are governed by backchannelLogoutLimiter only. */
router.post(
  '/openid/backchannel-logout',
  requireBackchannelLogoutEnabled,
  backchannelLogoutLimiter,
  parseBackchannelLogoutBody,
  handleBackchannelLogout,
);

router.use(loginLimiter);

const requireCallbackTenant = createPreAuthTenantGuard({
  failureRedirect: `${domains.client}/login?redirect=false&error=${ErrorTypes.AUTH_FAILED}&code=${TENANT_CONTEXT_REQUIRED}`,
});
const oauthHandler = createOAuthHandler();
const authenticateOpenIDCallback = createOpenIDCallbackAuthenticator({
  passport,
  logger,
  ...authFailureRedirectOptions,
});

router.get('/error', createOAuthErrorHandler({ logger, ...authFailureRedirectOptions }));

/**
 * Google Routes
 */
router.get(
  '/google',
  requirePreAuthTenantContext,
  passport.authenticate('google', {
    scope: ['openid', 'profile', 'email'],
    session: false,
  }),
);

router.get(
  '/google/callback',
  requireCallbackTenant,
  passport.authenticate('google', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['openid', 'profile', 'email'],
  }),
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Facebook Routes
 */
router.get(
  '/facebook',
  requirePreAuthTenantContext,
  passport.authenticate('facebook', {
    scope: ['public_profile'],
    profileFields: ['id', 'email', 'name'],
    session: false,
  }),
);

router.get(
  '/facebook/callback',
  requireCallbackTenant,
  passport.authenticate('facebook', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['public_profile'],
    profileFields: ['id', 'email', 'name'],
  }),
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * OpenID Routes
 */
router.get('/openid', requirePreAuthTenantContext, (req, res, next) => {
  return passport.authenticate('openid', {
    session: false,
    state: randomState(),
  })(req, res, next);
});

router.get(
  '/openid/callback',
  requireCallbackTenant,
  authenticateOpenIDCallback,
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * GitHub Routes
 */
router.get(
  '/github',
  requirePreAuthTenantContext,
  passport.authenticate('github', {
    scope: ['user:email', 'read:user'],
    session: false,
  }),
);

router.get(
  '/github/callback',
  requireCallbackTenant,
  passport.authenticate('github', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['user:email', 'read:user'],
  }),
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Discord Routes
 */
router.get(
  '/discord',
  requirePreAuthTenantContext,
  passport.authenticate('discord', {
    scope: ['identify', 'email'],
    session: false,
  }),
);

router.get(
  '/discord/callback',
  requireCallbackTenant,
  passport.authenticate('discord', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
    scope: ['identify', 'email'],
  }),
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * Apple Routes
 */
router.get(
  '/apple',
  requirePreAuthTenantContext,
  passport.authenticate('apple', {
    session: false,
  }),
);

router.post(
  '/apple/callback',
  requireCallbackTenant,
  passport.authenticate('apple', {
    failureRedirect: `${domains.client}/oauth/error`,
    session: false,
  }),
  setBalanceConfig,
  checkDomainAllowed,
  oauthHandler,
);

/**
 * SAML Routes
 */
router.get('/saml', requirePreAuthTenantContext, samlRelay.start, (req, res, next) =>
  passport.authenticate('saml', {
    session: false,
    additionalParams: { RelayState: req.oauthState },
  })(req, res, next),
);

router.post(
  '/saml/callback',
  requireCallbackTenant,
  samlRelay.verify(`${domains.client}/oauth/error`),
  passport.authenticate('saml', {
    failureRedirect: `${domains.client}/oauth/error`,
    failureMessage: true,
    session: false,
  }),
  oauthHandler,
);

module.exports = router;
