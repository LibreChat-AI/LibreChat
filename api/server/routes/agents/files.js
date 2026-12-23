const express = require('express');
const { createFileResponder, createRemoteAgentFileHandler } = require('@librechat/api');
const { checkBan, configMiddleware, requireTermsAcceptance } = require('~/server/middleware');
const { fileAccess } = require('~/server/middleware/accessResources/fileAccess');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { cleanFileName, getContentDisposition } = require('~/server/utils/files');
const {
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  checkRemoteAgentsFeature,
} = require('./middleware');

const router = express.Router();
const sendFile = createRemoteAgentFileHandler({
  serveFile: createFileResponder({ cleanFileName, getStrategyFunctions, getContentDisposition }),
});

router.use(preAuthTenantMiddleware);
router.use(requireRemoteAgentAuth);
router.use(checkBan);
router.use(requireTermsAcceptance);
router.use(configMiddleware);
router.use(checkRemoteAgentsFeature);

/**
 * @route GET /v1/files/:file_id/content
 * @desc Download a file that an agent generated for the caller
 * @access Private (remote agent credential required)
 */
router.get('/:file_id/content', fileAccess, sendFile);

module.exports = router;
