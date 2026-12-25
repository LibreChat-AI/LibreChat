const { nanoid } = require('nanoid');
const {
  withRefusedMCP,
  validateRequest,
  createErrorResponse,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createAgentModelHandlers,
  createRemoteAgentExecutor,
  isChatCompletionValidationFailure,
  withChatCompletionOutputAdmission,
} = require('@librechat/api');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const remoteAgentPorts = require('~/server/controllers/agents/remote');
const db = require('~/models');

const { getAgent } = remoteAgentPorts.deps;
const executor = createRemoteAgentExecutor(remoteAgentPorts.deps);

/**
 * Send an error response in OpenAI format
 */
function sendErrorResponse(
  res,
  statusCode,
  message,
  type = 'invalid_request_error',
  code = null,
  cause = undefined,
) {
  res.status(statusCode).json(withRefusedMCP(createErrorResponse(message, type, code), cause));
}

/**
 * OpenAI-compatible chat completions ingress adapter for agents.
 * Authentication and remote-agent authorization have already run in route middleware.
 *
 * POST /v1/chat/completions
 */
const handleOpenAIChatCompletion = async (req, res) => {
  const receivedAt = Date.now();
  const validation = validateRequest(req.body, {
    admitsWorkspaceDecisions: true,
    agent: req.agent,
  });
  if (isChatCompletionValidationFailure(validation)) {
    return sendErrorResponse(res, 400, validation.error);
  }

  let envelope;
  try {
    envelope = createAgentRunEnvelope({
      protocol: 'chat.completions',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.tenantId == null ? req.user : { ...req.user, tenantId: req.tenantId },
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendErrorResponse(res, 400, error.message, 'invalid_request_error');
    }
    throw error;
  }

  return executor.chat(envelope, remoteAgentPorts.chat(envelope, { req, res }));
};

/** GET /v1/models and GET /v1/models/:model */
const models = createAgentModelHandlers({
  getAgent,
  findAccessibleResources,
  getAgentModelSummaries: db.getAgentModelSummaries,
});

module.exports = {
  OpenAIChatCompletionController: withChatCompletionOutputAdmission(handleOpenAIChatCompletion),
  ListModelsController: models.listChatModels,
  GetModelController: models.getChatModel,
};
