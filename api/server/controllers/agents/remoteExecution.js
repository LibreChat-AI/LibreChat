const { createRemoteAgentExecutor } = require('@librechat/api');
const { executeOpenAIChatCompletion } = require('./openai');
const { executeResponse } = require('./responses');

const executeRemoteAgent = createRemoteAgentExecutor({
  'chat.completions': executeOpenAIChatCompletion,
  responses: executeResponse,
});

module.exports = { executeRemoteAgent };
