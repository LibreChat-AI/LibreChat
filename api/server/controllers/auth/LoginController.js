const { getAppConfig } = require('~/server/services/Config');
const {
  createLoginController,
  clearCloudFrontCookies,
  getAzureResponseEndpoint,
} = require('@librechat/api');
const { generate2FATempToken } = require('~/server/services/twoFactorService');
const { getUserById, deleteAllUserSessions } = require('~/models');
const { setAuthTokens } = require('~/server/services/AuthService');
const { onSignIn } = require('~/server/services/SignIn');

/** Records `req.authMethod` on the minted session, falling back to `'local'`. Every credential
 *  check that runs ahead of this controller (local, LDAP, passkey) sets `req.authMethod`. */
const loginController = createLoginController({
  endpoint: getAzureResponseEndpoint(process.env),
  getAppConfig,
  onSignIn,
  generate2FATempToken,
  getUserById,
  deleteAllUserSessions,
  setAuthTokens,
  clearCloudFrontCookies,
});

module.exports = { loginController };
