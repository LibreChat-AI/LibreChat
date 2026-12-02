const { generateAgentTitle, publishAgentTitle } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { CacheKeys } = require('librechat-data-provider');
const getLogStores = require('~/cache/getLogStores');
const { saveConvo, getConvo } = require('~/models');

/**
 * Generates an Agent conversation's title without saving it; the chat hands this to the
 * conversation's title task, which owns the deadline, the save and delivery.
 * @param {ServerRequest} req
 * @param {{ text: string, client: AgentClient, immediate?: boolean, signal?: AbortSignal }} params
 * @returns {Promise<string | undefined>}
 */
const generateTitle = (req, params) =>
  generateAgentTitle({ logger, env: process.env }, req, params);

/**
 * Generates and saves a title for a resumed approval turn, under the `titleMs` deadline.
 * @param {ServerRequest} req
 * @param {{ text: string, client: AgentClient, conversationId: string, onTitleGenerated?: Function }} params
 */
const addTitle = (req, params) =>
  publishAgentTitle(
    {
      saveConvo,
      getConvo,
      titleCache: getLogStores(CacheKeys.GEN_TITLE),
      logger,
      env: process.env,
    },
    req,
    params,
  );

module.exports = addTitle;
module.exports.generateTitle = generateTitle;
