const { CacheKeys } = require('librechat-data-provider');
const { createExternalSignIn } = require('@librechat/api');
const { setAuthTokens, clearOpenIDAuthTokens } = require('~/server/services/AuthService');
const { syncUserEntraGroupMemberships } = require('~/server/services/PermissionService');
const { sendOpenIDAuthResponse } = require('~/server/services/OpenIDRefreshRecovery');
const { getAppConfig } = require('~/server/services/Config');
const { onSignIn } = require('~/server/services/SignIn');
const { generateToken, getUserById } = require('~/models');
const checkBan = require('~/server/middleware/checkBan');
const getLogStores = require('~/cache/getLogStores');
const { getSealer } = require('~/cache/sealer');

/** Sign-ins through Google, OpenID, SAML and the other providers. */
module.exports = createExternalSignIn({
  clientDomain: process.env.DOMAIN_CLIENT,
  getStore: () => getLogStores(CacheKeys.EXTERNAL_SIGN_IN),
  getExchangeStore: () => getLogStores(CacheKeys.ADMIN_OAUTH_EXCHANGE),
  getSealer,
  getAppConfig,
  getUserById,
  checkBan,
  generateToken,
  setAuthTokens,
  syncUserEntraGroupMemberships,
  sendOpenIDAuthResponse,
  clearOpenIDAuthTokens,
  onSignIn,
});
