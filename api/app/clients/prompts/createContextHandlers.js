const axios = require('axios');
const {
  isEnabled,
  generateRagToken,
  logAxiosError,
  createRagContextHandlers,
} = require('@librechat/api');
const { getAgents } = require('~/models');

function createContextHandlers(req, userMessageContent) {
  return createRagContextHandlers({
    req,
    userMessageContent,
    ragApiUrl: process.env.RAG_API_URL,
    fullContextSetting: process.env.RAG_USE_FULL_CONTEXT,
    httpClient: axios,
    isEnabled,
    generateToken: generateRagToken,
    logAxiosError,
    getAgents,
  });
}

module.exports = createContextHandlers;
