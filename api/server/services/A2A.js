const mongoose = require('mongoose');
const { createResponseTasks, logger } = require('@librechat/data-schemas');
const { createA2AServer, GenerationJobManager, getSafeErrorMetadata } = require('@librechat/api');
const { backgroundResponses, submitInteractiveReview } = require('./Responses');
const { getEffectivePermissions } = require('./PermissionService');
const redaction = require('./Agents/redaction');
const { getAppConfig } = require('./Config');
const db = require('~/models');

module.exports = createA2AServer({
  origin: process.env.DOMAIN_SERVER,
  appOrigin: process.env.DOMAIN_CLIENT,
  jobs: GenerationJobManager,
  tasks: createResponseTasks(mongoose),
  responses: { ...backgroundResponses, submit: submitInteractiveReview },
  getEffectivePermissions,
  getAgent: db.getAgent,
  redact: redaction.message,
  getBaseConfig: () => getAppConfig({ baseOnly: true }),
  onError: (error) => logger.error('[A2A server] Request failed', getSafeErrorMetadata(error)),
});
