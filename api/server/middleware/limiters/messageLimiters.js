const {
  limiterCache,
  removePorts,
  createMessageLimiters,
  createAgentEventLimiter,
} = require('@librechat/api');
const denyRequest = require('~/server/middleware/denyRequest');
const { logViolation } = require('~/cache');

const { messageIpLimiter, messageUserLimiter } = createMessageLimiters({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
  denyRequest,
});

const agentEventUserLimiter = createAgentEventLimiter({
  max: process.env.AGENT_EVENT_USER_MAX,
  window: process.env.AGENT_EVENT_USER_WINDOW,
  store: limiterCache('agent_event_user_limiter'),
});

module.exports = {
  agentEventUserLimiter,
  messageIpLimiter,
  messageUserLimiter,
};
