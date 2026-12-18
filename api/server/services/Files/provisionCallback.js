const { createProvisionFilesCallback: createCallback } = require('@librechat/api');
const {
  provisionToCodeEnv,
  provisionBatchToCodeEnv,
  provisionToVectorDB,
} = require('~/server/services/Files/provision');
const db = require('~/models');
const { getFileStorage } = require('~/server/services/Files/operations');
const { uploadRegistry } = require('~/server/services/Files/Code/uploads');

/* Wiring only: binds this workspace's provisioning service and file model to the
 * ON_TOOL_EXECUTE callback implemented in packages/api. */
function createProvisionFilesCallback({
  req,
  agentToolContexts,
  resolvePrimaryAgentId,
  resolveExecutionContext,
}) {
  return createCallback({
    req,
    agentToolContexts,
    resolvePrimaryAgentId,
    resolveExecutionContext,
    fileStorage: getFileStorage(),
    uploadRegistry,
    provisionToCodeEnv,
    provisionBatchToCodeEnv,
    provisionToVectorDB,
    updateFile: db.updateFile,
    updateCodeEnvRef: db.updateFileCodeEnvRef,
    addEmbeddedEntity: db.addFileEmbeddedEntity,
  });
}

module.exports = { createProvisionFilesCallback };
