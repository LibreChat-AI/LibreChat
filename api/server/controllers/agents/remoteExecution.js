const { createRemoteAgentExecutor, createRemoteAgentDispatcher } = require('@librechat/api');
const { executeOpenAIChatCompletion } = require('./openai');
const { executeResponse } = require('./responses');

const executeRemoteAgent = createRemoteAgentExecutor({
  'chat.completions': executeOpenAIChatCompletion,
  responses: executeResponse,
});

const dispatchRemoteAgent = createRemoteAgentDispatcher(executeRemoteAgent);

module.exports = { executeRemoteAgent, dispatchRemoteAgent };
