const { getAppConfig } = require('~/server/services/Config');
const {
  createEnrollmentControllers,
  clearCloudFrontCookies,
  getAzureResponseEndpoint,
} = require('@librechat/api');
const {
  matchTOTPStep,
  getTOTPSecret,
  verifyBackupCode,
  generateBackupCodes,
} = require('~/server/services/twoFactorService');
const { setAuthTokens } = require('~/server/services/AuthService');
const { onSignIn } = require('~/server/services/SignIn');
const {
  getUserById,
  updateUser,
  consumeTOTPStep,
  updateTwoFactorEnrollment,
  findSession,
  deleteSession,
  deleteAllUserSessions,
  awaitAuthUserDocEviction,
} = require('~/models');

module.exports = createEnrollmentControllers({
  endpoint: getAzureResponseEndpoint(process.env),
  getAppConfig,
  onSignIn,
  getUserById,
  getTOTPSecret,
  matchTOTPStep,
  consumeTOTPStep,
  verifyBackupCode,
  generateBackupCodes,
  updateTwoFactorEnrollment,
  updateUser,
  findSession,
  deleteSession,
  deleteAllUserSessions,
  awaitAuthUserDocEviction,
  setAuthTokens,
  clearCloudFrontCookies,
});
