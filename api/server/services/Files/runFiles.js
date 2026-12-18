const { logger } = require('@librechat/data-schemas');
const { VisionModes } = require('librechat-data-provider');
const {
  createAxiosInstance,
  extractFileContext,
  hasEntityEmbeddings,
  getCodeApiAuthHeaders,
  encodeAndFormatAudios,
  encodeAndFormatVideos,
  getCodeExecutionBaseUrl,
  encodeAndFormatDocuments,
  createChatRunFileBindings,
} = require('@librechat/api');
const { processCodeOutput, runPreviewFinalize } = require('~/server/services/Files/Code/process');
const { provisionToCodeEnv, provisionToVectorDB } = require('~/server/services/Files/provision');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getRetentionExpiry } = require('~/server/services/Files/retention');
const { encodeAndFormat } = require('~/server/services/Files/images/encode');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getFileStorage } = require('~/server/services/Files/operations');
const { determineFileType } = require('~/server/utils');
const db = require('~/models');

/**
 * The files that the agents of one run share, on this app's storage, code and search services.
 * @param {Pick<
 *   Parameters<typeof createChatRunFileBindings>[0],
 *   'req' | 'contexts' | 'createdAt' | 'requestFiles' | 'getInputs' | 'artifactPromises' | 'emitAttachment'
 * >} run
 */
function createRunFileBindings(run) {
  const { req, contexts } = run;
  return createChatRunFileBindings({
    ...run,
    audit: (event) => logger.info('[agents:run-files]', event),
    loadFiles: (fileIds) => db.getRunFileCandidates(fileIds, req.user.tenantId),
    filterFiles: filterFilesByAgentAccess,
    listPublications: db.listRunArtifacts,
    provisioning: {
      fileStorage: getFileStorage(),
      provisionToCodeEnv,
      provisionToVectorDB,
      updateFile: db.updateFile,
      updateCodeEnvRef: db.updateFileCodeEnvRef,
      addEmbeddedEntity: db.addFileEmbeddedEntity,
      hasEntityEmbeddings,
      adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
    },
    fileMethods: {
      claimRunArtifactFile: db.claimRunArtifactFile,
      publishRunArtifactFile: db.publishRunArtifactFile,
      findRunArtifactFile: db.findRunArtifactFile,
    },
    processCodeOutput: (input) =>
      processCodeOutput({ ...input, getExpiry: () => getRetentionExpiry(req) }),
    snapshotAdapter: {
      request: createAxiosInstance(),
      getAuthHeaders: getCodeApiAuthHeaders,
      getBaseURL: getCodeExecutionBaseUrl,
      determineFileType,
    },
    finalize: runPreviewFinalize,
    getStrategyFunctions,
    encoder: {
      getAgent: (agentId) => contexts.get(agentId)?.fileEncodingAgent,
      encodeImages: (request, files, params) =>
        encodeAndFormat(request, files, params, VisionModes.agents),
      encodeDocuments: encodeAndFormatDocuments,
      encodeAudios: encodeAndFormatAudios,
      encodeVideos: encodeAndFormatVideos,
      extractText: extractFileContext,
    },
  });
}

module.exports = { createRunFileBindings };
