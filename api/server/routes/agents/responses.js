/**
 * Open Responses API routes for LibreChat agents.
 *
 * Implements the Open Responses specification for a forward-looking,
 * agentic API that uses items as the fundamental unit and semantic
 * streaming events.
 *
 * Usage:
 *   POST /v1/responses - Create a response
 *   GET /v1/models - List available agents
 *
 * Request format:
 *   {
 *     "model": "agent_id_here",
 *     "input": "Hello!" or [{ type: "message", role: "user", content: "Hello!" }],
 *     "stream": true,
 *     "previous_response_id": "optional_conversation_id"
 *   }
 *
 * @see https://openresponses.org/specification
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  keyRunContext,
  createRemoteModeration,
  createStoredToolContinuation,
  admitResponsesOutputProtection,
  restoreResponseToolSchemas,
} = require('@librechat/api');
const agentRunBalance = require('~/server/services/Agents/balance');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');
const db = require('~/models');
const {
  createResponse,
  getResponse,
  listModels,
} = require('~/server/controllers/agents/responses');
const {
  checkBan,
  agentRunLimiters,
  configMiddleware,
  agentRunConcurrency,
  requireTermsAcceptance,
} = require('~/server/middleware');
const {
  createBackgroundResponseHandlers,
  authenticateBackgroundResponses,
} = require('~/server/services/Responses');
const {
  checkAgentPermission,
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  checkRemoteAgentsFeature,
} = require('./middleware');

const router = express.Router();
const background = createBackgroundResponseHandlers({
  create: createResponse,
  retrieve: getResponse,
});
const continueTools = createStoredToolContinuation({
  getMessage: db.getMessage,
  logger,
});

router.use(preAuthTenantMiddleware);
router.use(authenticateBackgroundResponses(requireRemoteAgentAuth));
router.use(checkBan);
router.use(requireTermsAcceptance);
router.use(configMiddleware);
router.use(checkRemoteAgentsFeature);
router.use(keyRunContext);

/**
 * @route POST /v1/responses
 * @desc Create a model response following Open Responses specification
 * @access Private (API key auth required)
 *
 * Request body:
 * {
 *   "model": "agent_id",                // Required: The agent ID to use
 *   "input": "..." | [...],             // Required: String or array of input items
 *   "stream": true,                     // Optional: Whether to stream (default: false)
 *   "previous_response_id": "...",      // Optional: Previous response for continuation
 *   "instructions": "...",              // Optional: Additional instructions
 *   "tools": [...],                     // Optional: Additional tools
 *   "tool_choice": "auto",              // Optional: Tool choice mode
 *   "max_output_tokens": 4096,          // Optional: Max tokens
 *   "temperature": 0.7                  // Optional: Temperature
 * }
 *
 * Response (streaming):
 * - SSE stream with semantic events:
 *   - response.in_progress
 *   - response.output_item.added
 *   - response.content_part.added
 *   - response.output_text.delta
 *   - response.output_text.done
 *   - response.function_call_arguments.delta
 *   - response.output_item.done
 *   - response.completed
 *   - [DONE]
 *
 * Response (non-streaming):
 * {
 *   "id": "resp_xxx",
 *   "object": "response",
 *   "created_at": 1234567890,
 *   "status": "completed",
 *   "model": "agent_id",
 *   "output": [...],                    // Array of output items
 *   "usage": { ... }
 * }
 */
router.post(
  '/',
  ...agentRunLimiters,
  admitResponsesOutputProtection,
  checkAgentPermission,
  backgroundSignIn.attach,
  createRemoteModeration('responses', process.env),
  restoreResponseToolSchemas,
  agentRunConcurrency.admit,
  agentRunBalance.admitBackground,
  continueTools,
  agentRunConcurrency.run(background.create),
);
router.post('/:id/cancel', background.cancel);

/**
 * @route GET /v1/responses/models
 * @desc List available agents as models
 * @access Private (API key auth required)
 *
 * Response:
 * {
 *   "object": "list",
 *   "data": [
 *     {
 *       "id": "agent_id",
 *       "object": "model",
 *       "name": "Agent Name",
 *       "provider": "openai",
 *       ...
 *     }
 *   ]
 * }
 */
router.get('/models', listModels);

/**
 * @route GET /v1/responses/:id
 * @desc Retrieve a stored response by ID
 * @access Private (API key auth required)
 *
 * Response:
 * {
 *   "id": "resp_xxx",
 *   "object": "response",
 *   "created_at": 1234567890,
 *   "status": "completed",
 *   "model": "agent_id",
 *   "output": [...],
 *   "usage": { ... }
 * }
 */
router.get('/:id', background.retrieve);

module.exports = router;
