const express = require('express');
const {
  createMessageFilterPii,
  reportLocatorTraversalFailure,
  validateAssistantAttachments,
  validateAssistantId,
  rejectLegacyAssistantOutput,
} = require('@librechat/api');

const router = express.Router();
const { handleAbort, validateModel, buildEndpointOption } = require('~/server/middleware');
const validateConvoAccess = require('~/server/middleware/validate/convoAccess');
const guardSubagentThreadTurn = require('~/server/middleware/validate/subagentThreadTurn');
const validateAssistant = require('~/server/middleware/assistants/validate');
const enrollAssistantRun = require('~/server/middleware/assistants/run');
const chatController = enrollAssistantRun(require('~/server/controllers/assistants/chatV2'));
const { getFiles } = require('~/models');

router.post('/abort', handleAbort());

const filterMessageContent = createMessageFilterPii({
  onTraversalFailure: reportLocatorTraversalFailure,
  getConfig: (req) => req.config?.messageFilter?.pii,
  getFilters: (req) => req.config?.filters,
  getFiles,
});

/**
 * @route POST /
 * @desc Chat with an assistant
 * @access Public
 * @param {express.Request} req - The request object, containing the request data.
 * @param {express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
router.post(
  '/',
  rejectLegacyAssistantOutput,
  filterMessageContent,
  validateAssistantId,
  validateModel,
  buildEndpointOption,
  validateAssistant,
  validateConvoAccess,
  guardSubagentThreadTurn,
  validateAssistantAttachments,
  chatController,
);

module.exports = router;
