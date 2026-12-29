const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  createMessageFilterPii,
  rejectSessionBudgetModeration,
  getPreinspectedPrivateText,
  reportLocatorTraversalFailure,
  generateCheckAccess,
  skipAgentCheck,
  createChatResumeContext,
  createFixedApprovalResolver,
  GenerationJobManager,
  getSafeErrorMetadata,
  validateChatMessageIds,
  rejectClientOrigin,
  admitAssistantRequest,
  createOpenIDTokenRefresh,
  createQueuedSessionMiddleware,
  createKeyRunResume,
  createImageAreaGate,
  createOwnerTextFactory,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { PermissionTypes, Permissions, PermissionBits } = require('librechat-data-provider');
const {
  moderateText,
  // validateModel,
  validateChatConvoAccess,
  buildEndpointOption,
  canAccessAgentFromBody,
} = require('~/server/middleware');
const { getAccessibleMCPServers } = require('~/server/services/MCP');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { negotiateExistingGenerationProtocol } = require('~/server/controllers/agents/protocol');
const { initializeClient } = require('~/server/services/Endpoints/agents');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');
const { runSignIn } = require('~/server/services/Agents/host');
const guardSubagentThreadTurn = require('~/server/middleware/validate/subagentThreadTurn');
const AgentController = require('~/server/controllers/agents/request');
const ResumeController = require('~/server/controllers/agents/resume');
const addTitle = require('~/server/services/Endpoints/agents/title');
const balance = require('~/server/services/Agents/balance');
const {
  getFiles,
  getMessages,
  getRoleByName,
  getAgentWithVersionCount,
  getFixedScheduleJob,
  getQueuedOpenIDSession,
  getUserTextKey,
  addUserTextKey,
} = require('~/models');

const router = express.Router();

const checkAgentAccess = generateCheckAccess({
  permissionType: PermissionTypes.AGENTS,
  permissions: [Permissions.USE],
  skipCheck: skipAgentCheck,
  getRoleByName,
});
const checkAgentResourceAccess = canAccessAgentFromBody({
  requiredPermission: PermissionBits.VIEW,
});

const restoreResumeContext = createChatResumeContext({
  jobs: GenerationJobManager,
  resolveFixed: createFixedApprovalResolver({
    getOwnerText: createOwnerTextFactory('schedules', { getUserTextKey, addUserTextKey }),
    registry: { getFixedScheduleJob },
    canAccess: require('~/server/services/Schedules/pause'),
    jobs: GenerationJobManager,
  }),
  onError: (error) =>
    logger.warn('[agents/chat] Failed to restore resume context', getSafeErrorMetadata(error)),
});

router.use(rejectClientOrigin);
router.use(admitAssistantRequest);
router.use(validateChatMessageIds);
router.use(restoreResumeContext);
router.use(
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getPreinspectedText: getPreinspectedPrivateText,
    getFiles,
  }),
);
router.use(rejectSessionBudgetModeration(process.env));
router.use(moderateText);
router.use(checkAgentAccess);
router.use(checkAgentResourceAccess);
router.use(validateChatConvoAccess);
router.use(guardSubagentThreadTurn);
router.use(
  createQueuedSessionMiddleware({
    getKey: () => process.env.CREDS_KEY,
    remote: runSignIn.client,
    getQueuedOpenIDSession,
    createOpenIDSessionTokenProvider,
  }),
);
router.use(backgroundSignIn.attach);
router.use(buildEndpointOption);
router.use(
  createOpenIDTokenRefresh({
    getAccessibleMCPServers,
    createOpenIDSessionTokenProvider,
    getAgent: getAgentWithVersionCount,
  }),
);

const checkImageArea = createImageAreaGate({ getFiles, getMessages, getStrategyFunctions });

const controller = async (req, res, next) => {
  await AgentController(req, res, next, initializeClient, addTitle.generateTitle);
};

const resumeController = async (req, res, next) => {
  await ResumeController(req, res, next, initializeClient, addTitle);
};

/**
 * @route POST /resume
 * @desc Resume a generation paused for human-in-the-loop review (tool approval or
 *       ask-user answer). Shares this router's middleware so the agent/endpoint are
 *       reconstructed from the request exactly like a normal turn. Declared before
 *       `/:endpoint` so it is not captured as an ephemeral endpoint name.
 * @access Private
 * @returns {void}
 */
router.post(
  '/resume',
  createKeyRunResume(GenerationJobManager),
  balance.admitResume({
    jobs: GenerationJobManager,
    getProtocol: negotiateExistingGenerationProtocol,
    resume: resumeController,
  }),
);

/**
 * @route POST / (regular endpoint)
 * @desc Chat with an assistant
 * @access Public
 * @param {express.Request} req - The request object, containing the request data.
 * @param {express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
router.post('/fixed/dispatch', checkImageArea, controller);
router.post('/', checkImageArea, controller);

/**
 * @route POST /:endpoint (ephemeral agents)
 * @desc Chat with an assistant
 * @access Public
 * @param {express.Request} req - The request object, containing the request data.
 * @param {express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
router.post('/:endpoint', checkImageArea, controller);

module.exports = router;
