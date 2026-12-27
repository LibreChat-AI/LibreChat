const multer = require('multer');
const { logger } = require('@librechat/data-schemas');
const {
  createConversationImportHandlers,
  createOwnedFileWriter,
  prepareConversationExport,
  resolveImportMaxFileSize,
  standardCache,
} = require('@librechat/api');
const { distributedLock } = require('~/cache/distributedLock');
const { createImportBatchBuilder } = require('~/server/utils/import/importBatchBuilder');
const { getImporter, processConversation } = require('~/server/utils/import');
const {
  resolveImportDefaultModel,
  resolveImportEndpoint,
} = require('~/server/utils/import/defaults');
const { createStorage } = require('~/server/routes/files/multer');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { determineFileType } = require('~/server/utils/files');
const {
  createFile,
  deleteFileByFilter,
  findImportAttachment,
  claimImportRollback,
  prepareConversationImport,
  isAgentTriggerPrincipalActive,
} = require('~/models');

module.exports = createConversationImportHandlers({
  cache: standardCache('conversation-imports', undefined, undefined, { throwOnErrors: true }),
  lock: distributedLock,
  upload: multer({
    fileFilter: prepareConversationExport,
    storage: createStorage({ uniqueTempPath: true }),
    limits: { fileSize: resolveImportMaxFileSize(), files: 1, fields: 0 },
  }).single('file'),
  createImportBatchBuilder,
  getImporter,
  processConversation,
  resolveImportDefaultModel,
  resolveImportEndpoint,
  prepareConversationImport,
  findImportAttachment,
  claimImportRollback,
  createFile: createOwnedFileWriter({ createFile, isOwnerActive: isAgentTriggerPrincipalActive }),
  deleteFileByFilter,
  getStrategyFunctions,
  getFileStrategy,
  determineFileType,
  logger,
});
