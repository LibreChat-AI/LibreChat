require('../config/credentials');
require('module-alias')({ base: require('node:path').resolve(__dirname, '..') });
const mongoose = require('mongoose');
const { createStreamServices, GenerationJobManager, runDiscordWorker } = require('@librechat/api');
const { connectDb } = require('~/db');
const { bindAgentTriggerDispatch } = require('./services/Agents/triggers');
const { startWorker, stopWorker } = require('./services/DiscordControl');

void runDiscordWorker({
  streams: createStreamServices,
  jobs: GenerationJobManager,
  connect: connectDb,
  disconnect: () => mongoose.disconnect(),
  bindDispatch: bindAgentTriggerDispatch,
  start: startWorker,
  stop: stopWorker,
  port: process.env.PORT,
  selfUrl: process.env.AGENT_TRIGGERS_SELF_URL,
});
