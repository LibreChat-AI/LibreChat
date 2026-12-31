const { CacheKeys } = require('librechat-data-provider');
const {
  isEnabled,
  getAdminPanelUrl,
  getSessionExpiry,
  createExternalSignIn,
  shouldUseSecureCookie,
} = require('@librechat/api');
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
  getSettings: () => ({
    clientDomain: process.env.DOMAIN_CLIENT,
    adminPanelUrl: getAdminPanelUrl(),
    jwtSecret: process.env.JWT_SECRET,
    sessionExpiry: getSessionExpiry(process.env.SESSION_EXPIRY),
    reuseOpenIDTokens: isEnabled(process.env.OPENID_REUSE_TOKENS),
    useEndSessionEndpoint: isEnabled(process.env.OPENID_USE_END_SESSION_ENDPOINT),
    secureCookies: shouldUseSecureCookie(),
  }),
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
