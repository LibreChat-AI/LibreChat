const express = require('express');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const {
  generateCheckAccess,
  shouldCheckMCPPluginUse,
  rejectReservedPluginAuth,
  createUserPreferencesHandler,
  createDisplayNameHandler,
  preAuthTenantMiddleware,
  requirePreAuthTenantContext,
} = require('@librechat/api');
const {
  updateUserPluginsController,
  resendVerificationController,
  getTermsStatusController,
  acceptTermsController,
  verifyEmailController,
  requestEmailChangeController,
  confirmEmailChangeController,
  deleteUserController,
  getUserController,
} = require('~/server/controllers/UserController');
const {
  verifyEmailLimiter,
  emailChangeLimiter,
  emailChangeSubmissionLimiter,
  emailChangeSubmissionIpLimiter,
  verifyEmailSubmissionLimiter,
  configMiddleware,
  strictConfigMiddleware,
  canDeleteAccount,
  requireJwtAuth,
} = require('~/server/middleware');

const settings = require('./settings');
const { getRoleByName, updateUserStatefulCodeEnvironment, updateUser } = require('~/models');

const router = express.Router();

const checkMCPPluginUse = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE],
  skipCheck: (req) => !shouldCheckMCPPluginUse(req),
  getRoleByName,
});

const updateUserPreferences = createUserPreferencesHandler({
  updateStatefulCodeEnvironment: updateUserStatefulCodeEnvironment,
});

router.use('/settings', settings);
router.get('/', requireJwtAuth, getUserController);
router.patch('/preferences', requireJwtAuth, configMiddleware, updateUserPreferences);
router.patch('/name', requireJwtAuth, strictConfigMiddleware, createDisplayNameHandler(updateUser));
router.get('/terms', requireJwtAuth, getTermsStatusController);
router.post('/terms/accept', requireJwtAuth, acceptTermsController);
router.post(
  '/plugins',
  requireJwtAuth,
  checkMCPPluginUse,
  rejectReservedPluginAuth,
  updateUserPluginsController,
);
router.delete(
  '/delete',
  requireJwtAuth,
  canDeleteAccount,
  strictConfigMiddleware,
  deleteUserController,
);
router.post(
  '/email/change',
  requireJwtAuth,
  emailChangeLimiter,
  strictConfigMiddleware,
  requestEmailChangeController,
);
router.post(
  '/email/verify',
  emailChangeSubmissionIpLimiter,
  emailChangeSubmissionLimiter,
  confirmEmailChangeController,
);
router.post(
  '/verify',
  preAuthTenantMiddleware,
  requirePreAuthTenantContext,
  verifyEmailSubmissionLimiter,
  verifyEmailController,
);
router.post(
  '/verify/resend',
  preAuthTenantMiddleware,
  requirePreAuthTenantContext,
  verifyEmailLimiter,
  resendVerificationController,
);

module.exports = router;
