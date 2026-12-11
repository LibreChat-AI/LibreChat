const { getAppConfig } = require('~/server/services/Config');
const {
  createEnrollmentControllers,
  clearCloudFrontCookies,
  getAzureResponseEndpoint,
  isPrivateAzureResponse,
} = require('@librechat/api');
const {
  verifyTOTP,
  getTOTPSecret,
  verifyBackupCode,
  generateBackupCodes,
} = require('~/server/services/twoFactorService');
const { setAuthTokens } = require('~/server/services/AuthService');
const {
  getUserById,
  updateUser,
  updateTwoFactorEnrollment,
  findSession,
  deleteSession,
  deleteAllUserSessions,
  awaitAuthUserDocEviction,
} = require('~/models');

module.exports = createEnrollmentControllers({
  endpoint: getAzureResponseEndpoint(process.env),
  privateAzure: isPrivateAzureResponse(process.env),
  getAppConfig,
  getUserById,
  getTOTPSecret,
  verifyTOTP,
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
