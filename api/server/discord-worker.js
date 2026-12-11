require('../config/credentials');
require('module-alias')({ base: require('node:path').resolve(__dirname, '..') });
const mongoose = require('mongoose');
const { runDiscordWorker } = require('@librechat/api');
const { connectDb } = require('~/db');
const { getAppConfig } = require('./services/Config/app');
const { getAccessibleMCPServers } = require('./services/MCP');
const { startWorker, stopWorker } = require('./services/DiscordControl');
const {
  initializeAgentTriggerService,
  stopAgentTriggerService,
} = require('./services/Agents/triggers');

void runDiscordWorker({
  connect: connectDb,
  disconnect: () => mongoose.disconnect(),
  config: getAppConfig,
  triggers: (options) => initializeAgentTriggerService({ ...options, getAccessibleMCPServers }),
  stopTriggers: stopAgentTriggerService,
  start: startWorker,
  stop: stopWorker,
  port: Number(process.env.PORT ?? 3080),
});
