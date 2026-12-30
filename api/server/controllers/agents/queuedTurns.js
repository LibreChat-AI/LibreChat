const {
  GenerationJobManager,
  createAgentQueuedTurnEnqueueHandlers,
  handleAgentQueuedTurnList,
  handleAgentQueuedTurnCancel,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');
const { createAgentAccessCheck } = require('./steer');
const dependencies = (req) => {
  /** Keep trigger-service composition lazy so importing the route for unrelated
   * middleware probes does not initialize or require the worker graph. */
  const {
    scheduleAgentQueuedTurn,
    cancelAgentQueuedTurn,
  } = require('~/server/services/Agents/triggers');
  return {
    methods: db,
    config: req.config,
    getKey: () => process.env.CREDS_KEY,
    lifecycle: {
      schedule: scheduleAgentQueuedTurn,
      cancel: cancelAgentQueuedTurn,
    },
    getFiles: db.getFiles,
    holdFiles: db.holdFiles,
    updateFilesUsage: db.updateFilesUsage,
    checkAgentAccess: createAgentAccessCheck(req),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  };
};

const send = (res, result) => res.status(result.status).json(result.body);

const { enqueue: AgentQueuedTurnEnqueueController, enqueueV2: AgentQueuedTurnEnqueueV2Controller } =
  createAgentQueuedTurnEnqueueHandlers(dependencies);

const AgentQueuedTurnListController = async (req, res) => {
  try {
    return send(
      res,
      await handleAgentQueuedTurnList(
        req.user ?? {},
        req.query?.conversationId,
        dependencies(req),
        req.query?.clientRequestIds,
      ),
    );
  } catch (error) {
    logger.error('[AgentQueuedTurns] Failed to list turns', error);
    return res.status(500).json({ code: 'QUEUED_TURN_LIST_FAILED' });
  }
};

const AgentQueuedTurnCancelController = async (req, res) => {
  try {
    return send(
      res,
      await handleAgentQueuedTurnCancel(
        req.user ?? {},
        req.params?.queuedTurnId,
        dependencies(req),
        req.query?.resend,
      ),
    );
  } catch (error) {
    logger.error('[AgentQueuedTurns] Failed to cancel turn', error);
    return res.status(500).json({ code: 'QUEUED_TURN_CANCEL_FAILED' });
  }
};

module.exports = {
  AgentQueuedTurnEnqueueController,
  AgentQueuedTurnEnqueueV2Controller,
  AgentQueuedTurnListController,
  AgentQueuedTurnCancelController,
};
