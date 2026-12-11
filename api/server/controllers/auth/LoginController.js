const { getAppConfig } = require('~/server/services/Config');
const {
  createLoginController,
  clearCloudFrontCookies,
  getAzureResponseEndpoint,
  isPrivateAzureResponse,
} = require('@librechat/api');
const { generate2FATempToken } = require('~/server/services/twoFactorService');
const { getUserById, deleteAllUserSessions } = require('~/models');
const { setAuthTokens } = require('~/server/services/AuthService');

/** Records `req.authMethod` on the minted session, falling back to `'local'`. Every credential
 *  check that runs ahead of this controller (local, LDAP, passkey) sets `req.authMethod`. */
const loginController = createLoginController({
  endpoint: getAzureResponseEndpoint(process.env),
  privateAzure: isPrivateAzureResponse(process.env),
  getAppConfig,
  generate2FATempToken,
  getUserById,
  deleteAllUserSessions,
  setAuthTokens,
  clearCloudFrontCookies,
});

module.exports = { loginController };
