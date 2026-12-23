const { logger } = require('@librechat/data-schemas');
const {
  cacheConfig,
  removePorts,
  limiterCache,
  ioredisClient,
  createRunSlots,
  getSafeErrorMetadata,
  createMessageLimiters,
  createAgentEventLimiter,
  createAgentRunConcurrency,
  createAgentRunRateLimiters,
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

const agentRunLimiters = createAgentRunRateLimiters({
  user: {
    max: process.env.AGENT_RUN_USER_MAX,
    window: process.env.AGENT_RUN_USER_WINDOW,
    store: limiterCache('agent_run_user_limiter'),
  },
  key: {
    max: process.env.AGENT_RUN_KEY_MAX,
    window: process.env.AGENT_RUN_KEY_WINDOW,
    store: limiterCache('agent_run_key_limiter'),
  },
});

const agentRunConcurrency = createAgentRunConcurrency({
  slots: createRunSlots({ redisClient: cacheConfig.USE_REDIS ? ioredisClient : null }),
  max: process.env.AGENT_RUN_CONCURRENT_MAX,
  lease: process.env.AGENT_RUN_CONCURRENT_LEASE,
  onError: (error) =>
    logger.error('[agentRunConcurrency] Slot store failed', getSafeErrorMetadata(error)),
});

module.exports = {
  agentRunLimiters,
  agentRunConcurrency,
  agentEventUserLimiter,
  messageIpLimiter,
  messageUserLimiter,
};
