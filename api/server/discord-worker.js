require('../config/credentials');
require('module-alias')({ base: require('node:path').resolve(__dirname, '..') });
const mongoose = require('mongoose');
const { runDiscordWorker } = require('@librechat/api');
const { connectDb } = require('~/db');
const { bindAgentTriggerDispatch } = require('./services/Agents/triggers');
const { startWorker, stopWorker } = require('./services/DiscordControl');

void runDiscordWorker({
  connect: connectDb,
  disconnect: () => mongoose.disconnect(),
  bindDispatch: bindAgentTriggerDispatch,
  start: startWorker,
  stop: stopWorker,
  port: Number(process.env.PORT ?? 3080),
});
