/**
 * The steps of a chat turn that both sides of the hand-over take: the web process for every chat
 * request, and the process that executes runs for the turns it was handed.
 */
const {
  keyRunContext,
  applyTurnMemoryPolicy,
  isPreDenialTextSubmission,
  agentStartupTelemetryMiddleware,
} = require('@librechat/api');
const {
  protectChatTelemetry,
  protectDetachedDispatchTelemetry,
} = require('@librechat/api/telemetry');
const { strictConfigMiddleware } = require('~/server/middleware');

/** Decides what the turn may tell the model about the person, once its origin is known. */
const applyMemoryPolicy = (req, _res, next) => {
  applyTurnMemoryPolicy(req);
  next();
};

const loadConfig = protectChatTelemetry(strictConfigMiddleware);
const loadStartupConfig = protectChatTelemetry(
  strictConfigMiddleware,
  agentStartupTelemetryMiddleware,
);
/** Text is only looked at under the policy of its own configuration. */
const loadTextConfig = (req, res, next) =>
  isPreDenialTextSubmission(req) ? loadStartupConfig(req, res, next) : next();

/** Follows the intake of a handed-over turn; the chat routes come after it. */
const handedOver = [
  applyMemoryPolicy,
  keyRunContext,
  protectDetachedDispatchTelemetry,
  loadTextConfig,
  loadConfig,
];

module.exports = { applyMemoryPolicy, loadConfig, loadTextConfig, handedOver };
