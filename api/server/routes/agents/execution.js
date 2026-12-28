/**
 * What executes a run of the agents API, after its caller was signed in and its rate limits were
 * counted. The routers mount it behind `handOver`; the run process mounts it behind its intake.
 */
const {
  createRemoteModeration,
  createChatContinuationCheck,
  admitChatCompletionOutputProtection,
} = require('@librechat/api');
const { createResponse, getResponse } = require('~/server/controllers/agents/responses');
const { OpenAIChatCompletionController } = require('~/server/controllers/agents/openai');
const { createBackgroundResponseHandlers } = require('~/server/services/Responses');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');
const { agentRunConcurrency } = require('~/server/middleware');
const { checkAgentPermission } = require('./middleware');
const { executeRun } = require('./run');
const db = require('~/models');

const background = createBackgroundResponseHandlers({
  create: createResponse,
  retrieve: getResponse,
});

const chatCompletion = [
  admitChatCompletionOutputProtection,
  checkAgentPermission,
  createChatContinuationCheck({ findKeyAnswer: db.findKeyAnswer }),
  backgroundSignIn.attach,
  createRemoteModeration('chat.completions', process.env),
  agentRunConcurrency.admit,
  agentRunConcurrency.run(OpenAIChatCompletionController),
];

const response = executeRun(background.create, [checkAgentPermission]);

module.exports = { background, chatCompletion, response };
