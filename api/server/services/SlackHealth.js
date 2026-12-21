const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const { logger, createSlackWorkspaceStorage } = require('@librechat/data-schemas');
const {
  standardCache,
  createSlackGatewayPulse,
  createSlackEventMarker,
} = require('@librechat/api');

const logError = (metadata) => logger.warn('[SlackHealth] Status write failed', metadata);

module.exports = {
  pulse: createSlackGatewayPulse(standardCache(CacheKeys.SLACK_GATEWAY_PULSE), logError),
  markEvent: createSlackEventMarker(createSlackWorkspaceStorage(mongoose), logError),
};
