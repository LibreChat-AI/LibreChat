const fs = require('fs');
const mime = require('mime');
const { v4 } = require('uuid');
const {
  isUUID,
  megabyte,
  FileContext,
  FileSources,
  EToolResources,
  mergeCodeEnvRef,
  mergeFileConfig,
  AgentCapabilities,
  checkOpenAIStorage,
  removeNullishValues,
  getEndpointFileConfig,
  resolveUploadLLMDeliveryPath,
  resolveSandboxFilename,
  canToolResourceConsume,
  isMessageFileUpload,
  isResponsesApiUpload,
  isSpeechProviderConfigured,
  getCustomEndpointProvider,
} = require('librechat-data-provider');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  isRagEnabled,
  sanitizeFilename,
  getSafeErrorMetadata,
  isMissingStorageError,
  createDeleteFileWithSecondaryStorage,
  finalizeFileDeletion,
  parseText,
  processAudioFile,
  extractContextText,
  extractDocumentText,
  extractInspectableFileText,
  persistExtractedTextFile,
  assertExtractedTextInspectable,
  getFileExtractionLogDetails,
  getUploadExtractedTextPlan,
  resolveUploadFallback,
  UPLOAD_EXTRACTED_TEXT_PLANS,
  abortOnClose,
  inspectLargeContent,
  extractFileContent,
  hasActiveFileFieldPolicy,
  sendUploadSuccess,
  getStorageMetadata,
  contentFilterBlockResponse,
  sweepExpiredFiles: sweepExpiredFilesWithDeps,
  createRecordExists,
  createStoredUploadDelete,
  withStoredUploadCleanup,
  createOwnedFileWriter,
  recordAgentUpload,
  resolveAgentUploadBasePath,
  shouldConvertAgentUploadImage,
  startFileSweeps,
  createStoredFileChecker,
  hasLocalFile,
  hasS3File,
  hasCloudFrontFile,
  getAzureContainerClient,
  getFirebaseStorage,
  deleteAgentWithFiles: deleteAgentWithFilesAndDeps,
  resolveToolRoleGrants,
  resolveAgentUploadRouting,
  createCodeApiRateLimitBudget,
  getCodeApiUploadOptions,
  createOCRAuthLoader,
  withCodeApiUploadRecovery,
  failUnresolvedFile,
  isLeader,
  isShutdownInProgress,
  uploadImageBuffer: uploadImageBufferWithDeps,
  saveBase64Image: saveBase64ImageWithDeps,
  UploadRefusalError,
} = require('@librechat/api');
const { resizeAndConvert, resizeImageBuffer } = require('~/server/services/Files/images');
const { loadAuthValues } = require('~/server/services/Tools/credentials');
const { getUserPluginAuthValue } = require('~/server/services/PluginService');
const loadOCRAuthValues = createOCRAuthLoader({ env: process.env, getUserPluginAuthValue });
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { checkCapability } = require('~/server/services/Config');
const { LB_QueueAsyncCall } = require('~/server/utils/queue');
const { getRetentionExpiry, getAgentFileRetentionExpiry } = require('./retention');
const { getStrategyFunctions, readRemoteFileBuffer } = require('./strategies');
const { uploadRegistry } = require('./Code/uploads');
const agentPictures = require('./pictures');
const { STTService } = require('./Audio/STTService');
const db = require('~/models');
const { getFileStorage } = require('~/server/services/Files/operations');

/**
 * Creates a modular file upload wrapper that ensures filename sanitization
 * across all storage strategies. This prevents storage-specific implementations
 * from having to handle sanitization individually.
 *
 * @param {Function} uploadFunction - The storage strategy's upload function
 * @returns {Function} - Wrapped upload function with sanitization
 */
const createSanitizedUploadWrapper = (uploadFunction) => {
  return async (params) => {
    const { req, file, file_id, ...restParams } = params;

    // Create a modified file object with sanitized original name
    // This ensures consistent filename handling across all storage strategies
    const sanitizedFile = {
      ...file,
      originalname: sanitizeFilename(file.originalname),
    };

    return uploadFunction({ req, file: sanitizedFile, file_id, ...restParams });
  };
};

/**
 * Enqueues the delete operation to the leaky bucket queue if necessary, or adds it directly to promises.
 *
 * @param {object} params - The passed parameters.
 * @param {ServerRequest} params.req - The express request object.
 * @param {MongoFile} params.file - The file object to delete.
 * @param {Function} params.deleteFile - The delete file function.
 * @param {Promise[]} params.promises - The array of promises to await.
 * @param {Set<string>} params.resolvedFileIds - File IDs whose storage delete succeeded.
 * @param {Set<string>} params.failedFileIds - File IDs whose storage delete failed.
 */
function enqueueDeleteOperation({
  req,
  file,
  deleteFile,
  promises,
  resolvedFileIds,
  failedFileIds,
}) {
  if (checkOpenAIStorage(file.source)) {
    // Enqueue to leaky bucket
    promises.push(
      new Promise((resolve, reject) => {
        LB_QueueAsyncCall(
          () => deleteFile(req, file),
          [],
          (err, result) => {
            if (err) {
              if (isMissingStorageError(err)) {
                resolvedFileIds.add(file.file_id);
                logger.warn('File storage was already missing during delete', err);
                resolve(result);
                return;
              }
              failedFileIds.add(file.file_id);
              logger.error('Error deleting archived provider file', getSafeErrorMetadata(err));
              reject(err);
            } else {
              resolvedFileIds.add(file.file_id);
              resolve(result);
            }
          },
        );
      }),
    );
  } else {
    // Add directly to promises
    promises.push(
      deleteFile(req, file)
        .then(() => resolvedFileIds.add(file.file_id))
        .catch((err) => {
          if (isMissingStorageError(err)) {
            resolvedFileIds.add(file.file_id);
            logger.warn('File storage was already missing during delete', err);
            return;
          }
          failedFileIds.add(file.file_id);
          logger.error('Error deleting file', err);
          return Promise.reject(err);
        }),
    );
  }
}

const getDeleteMethod = ({ source, deletionMethods }) => {
  if (deletionMethods[source]) {
    return deletionMethods[source];
  }

  const { deleteFile } = getStrategyFunctions(source);
  if (!deleteFile) {
    throw new Error(`Delete function not implemented for ${source}`);
  }

  deletionMethods[source] = deleteFile;
  return deleteFile;
};

const createOwnedFile = createOwnedFileWriter({
  createFile: (...args) => db.createFile(...args),
  isOwnerActive: (userId) => db.isAgentTriggerPrincipalActive(userId),
  removeRecord: (fileId) => db.deleteFile(fileId),
});

const resolveUploadDeleteFile = (source) =>
  createStoredUploadDelete({
    source,
    getDeleteFile: (src) => getStrategyFunctions(src).deleteFile,
  });

// TODO: refactor as currently only image files can be deleted this way
// as other filetypes will not reside in public path
/**
 * Deletes a list of files from the server filesystem and the database.
 *
 * @param {Object} params - The params object.
 * @param {MongoFile[]} params.files - The file objects to delete.
 * @param {ServerRequest} params.req - The express request object.
 * @param {DeleteFilesBody} params.req.body - The request body.
 * @param {string} [params.req.body.agent_id] - The agent ID if file uploaded is associated to an agent.
 *
 * @returns {Promise<{ deletedFileIds: string[], failedFileIds: string[] }>}
 * @throws {Error} When storage deletion cannot be scheduled or file metadata cleanup fails.
 */
const processDeleteRequest = async ({ req, files }) => {
  const resolvedFileIds = new Set();
  const failedFileIds = new Set();
  const removedFileIds = new Set();
  const ragEnabled = isRagEnabled(process.env.RAG_API_URL);
  const deletionMethods = {};
  const promises = [];

  for (const file of files) {
    const source = file.source ?? FileSources.local;

    if (source === FileSources.text) {
      resolvedFileIds.add(file.file_id);
      continue;
    }

    const deleteFile = getDeleteMethod({ source, deletionMethods });
    enqueueDeleteOperation({
      req,
      file,
      deleteFile: createDeleteFileWithSecondaryStorage({
        source,
        deleteFile,
        getDeleteFile: (src) => getDeleteMethod({ source: src, deletionMethods }),
        clearFileEmbeddings: db.clearFileEmbeddings,
        isFileStorageClean: db.isFileStorageClean,
        fileStorage: getFileStorage(),
        logger,
        ragEnabled,
        onRemoval: () => removedFileIds.add(file.file_id),
      }),
      promises,
      resolvedFileIds,
      failedFileIds,
    });
  }

  await Promise.allSettled(promises);
  return finalizeFileDeletion(
    {
      deletedFileIds: [...resolvedFileIds],
      failedFileIds: [...failedFileIds],
      removedFileIds,
      files,
      userId: req.user.id,
      tenantId: req.user.tenantId,
      settleHours: req.config?.fileConfig?.vectorUploadSettleHours,
      fileConfig: req.config?.fileConfig,
      ragEnabled,
    },
    {
      deleteFiles: db.deleteFiles,
      getClaimedFiles: db.getClaimedFiles,
      removeAgentResourceFilesFromAllAgents: db.removeAgentResourceFilesFromAllAgents,
      failTrashedFiles: db.failTrashedFiles,
      logger,
    },
  );
};

/** Deletes an agent and moves the deleter's unused uploads for it to Trash. */
const deleteAgentWithFiles = (search, req) =>
  deleteAgentWithFilesAndDeps(
    { search, req },
    {
      deleteAgent: db.deleteAgent,
      pictures: agentPictures,
      getAgentUploadIds: db.getAgentUploadIds,
      getUsedFileIds: db.getUsedFileIds,
      trashFile: db.trashFile,
    },
  );

const getSweepUserById = (userId) => db.getUserById(userId, 'role idOnTheSource');

/**
 * Deletes expired file storage before removing the corresponding File records.
 *
 * Mongo TTL indexes delete only the metadata document, so file retention uses
 * this application sweep for records with `expiredAt` instead.
 *
 * @param {object} params
 * @param {AppConfig} params.appConfig
 * @param {number} [params.limit]
 * @param {(options?: object) => Promise<AppConfig>} [params.loadAppConfig]
 * @returns {Promise<{ scanned: number, deleted: number, failed: number }>}
 */
async function sweepExpiredFiles(options = {}) {
  return sweepExpiredFilesWithDeps(options, {
    getExpiredFiles: db.getExpiredFiles,
    processDeleteRequest,
    incrementFileDeletionAttempts: db.incrementFileDeletionAttempts,
    deferExpiredFile: db.deferExpiredFile,
    postponeExpiredFileForGrace: db.postponeExpiredFileForGrace,
    ragEnabled: isRagEnabled(process.env.RAG_API_URL),
    releaseHeldFiles: db.releaseHeldFiles,
    getUserById: getSweepUserById,
    isShuttingDown: isShutdownInProgress,
    logger,
  });
}

const hasStoredFile = (req, file, options) =>
  createStoredFileChecker({
    hasLocalFile,
    hasS3File,
    hasCloudFrontFile,
    getAzureContainerClient,
    getFirebaseStorage,
    ragBaseUrl: process.env.RAG_API_URL,
    azureContainerName: process.env.AZURE_CONTAINER_NAME,
  })(req, file, options);

function startExpiredFileSweep(options = {}) {
  return startFileSweeps(options, {
    claimTrashedFile: db.claimTrashedFile,
    retryTrashedFile: db.retryTrashedFile,
    postponeTrashedFileForGrace: db.postponeTrashedFileForGrace,
    getCleanupGraceSummary: db.getCleanupGraceSummary,
    ragEnabled: isRagEnabled(process.env.RAG_API_URL),
    processDeleteRequest,
    hasStoredFile,
    getUserById: getSweepUserById,
    sweepExpiredFiles,
    runAsSystem,
    isLeader,
    isShuttingDown: isShutdownInProgress,
    logger,
  });
}

const fileRecordExists = (stored) => createRecordExists((id) => db.findFileById(id))(stored);

/**
 * Processes a file URL using a specified file handling strategy. This function accepts a strategy name,
 * fetches the corresponding file processing functions (for saving and retrieving file URLs), and then
 * executes these functions in sequence. It first saves the file using the provided URL and then retrieves
 * the URL of the saved file. If any error occurs during this process, it logs the error and throws an
 * exception with an appropriate message.
 *
 * @param {Object} params - The parameters object.
 * @param {FileSources} params.fileStrategy - The file handling strategy to use.
 * Must be a value from the `FileSources` enum, which defines different file
 * handling strategies (like saving to Firebase, local storage, etc.).
 * @param {string} params.userId - The user's unique identifier. Used for creating user-specific paths or
 * references in the file handling process.
 * @param {string} params.URL - The URL of the file to be processed.
 * @param {string} params.fileName - The name that will be used to save the file (including extension)
 * @param {string} params.basePath - The base path or directory where the file will be saved or retrieved from.
 * @param {FileContext} params.context - The context of the file (e.g., 'avatar', 'image_generation', etc.)
 * @param {string} [params.tenantId] - Optional tenant identifier for tenant-prefixed storage paths.
 * @param {ServerRequest} [params.req] - Request context used to apply data retention metadata.
 * @returns {Promise<MongoFile>} A promise that resolves to the DB representation (MongoFile)
 *  of the processed file. It throws an error if the file processing fails at any stage.
 */
const processFileURL = async ({
  fileStrategy,
  userId,
  URL,
  fileName,
  basePath,
  context,
  tenantId,
  req,
}) => {
  const retentionExpiryPromise = getRetentionExpiry(req);
  const { saveURL, getFileURL, deleteByPath } = getStrategyFunctions(fileStrategy);
  try {
    const savedFile = await saveURL({ userId, URL, fileName, basePath, tenantId });
    if (!savedFile) {
      throw new Error(`Strategy "${fileStrategy}" did not save "${fileName}"`);
    }

    const {
      bytes = 0,
      type = '',
      dimensions = {},
    } = typeof savedFile === 'string' ? {} : savedFile;
    const fallbackFileName =
      fileStrategy === FileSources.local || fileStrategy === FileSources.firebase
        ? `${userId}/${fileName}`
        : fileName;
    const filepath =
      typeof savedFile === 'string'
        ? savedFile
        : (savedFile.filepath ??
          (await getFileURL({ userId, fileName: fallbackFileName, basePath, tenantId })));
    if (!filepath) {
      await failUnresolvedFile({
        source: fileStrategy,
        remove: deleteByPath,
        userId,
        fileName,
        basePath,
      });
    }
    const storageMetadata = getStorageMetadata({
      filepath,
      source: fileStrategy,
      storageKey: typeof savedFile === 'string' ? undefined : savedFile.storageKey,
      storageRegion: typeof savedFile === 'string' ? undefined : savedFile.storageRegion,
    });

    const file_id = v4();
    const storedCleanup = {
      /* Strategies validate ownership against the request user, which the callers' optional
       * request may not carry. */
      req: req ?? { user: { id: userId, tenantId } },
      logger,
      recordExists: fileRecordExists,
      resolveDeleteFile: () => getStrategyFunctions(fileStrategy).deleteFile,
      stored: {
        file_id,
        filepath,
        user: userId,
        tenantId,
        source: fileStrategy,
        storageKey: typeof savedFile === 'string' ? undefined : savedFile.storageKey,
        storageRegion: typeof savedFile === 'string' ? undefined : savedFile.storageRegion,
      },
    };
    return await withStoredUploadCleanup(
      { ...storedCleanup, trackWrite: true },
      async (beginWrite) => {
        const retentionExpiry = await retentionExpiryPromise;
        beginWrite();
        return db.createFile(
          {
            user: userId,
            file_id,
            bytes,
            filepath,
            ...storageMetadata,
            filename: fileName,
            source: fileStrategy,
            type,
            context,
            ...retentionExpiry,
            tenantId,
            width: dimensions.width,
            height: dimensions.height,
          },
          true,
        );
      },
    );
  } catch (error) {
    logger.error(`Error while processing the image with ${fileStrategy}:`, error);
    throw new Error(`Failed to process the image with ${fileStrategy}. ${error.message}`);
  }
};

/**
 * Applies the current strategy for image uploads.
 * Saves file metadata to the database with an expiry TTL.
 *
 * @param {Object} params - The parameters object.
 * @param {ServerRequest} params.req - The Express request object.
 * @param {Express.Response} [params.res] - The Express response object.
 * @param {ImageMetadata} params.metadata - Additional metadata for the file.
 * @param {boolean} params.returnFile - Return the converted file's metadata without persisting it, for a caller that creates its own record.
 * @param {import('@librechat/api').UploadSseStream | null} [params.sseStream] - Active upload SSE stream, if enabled.
 * @returns {Promise<void>}
 */
const processImageFile = async ({ req, res, metadata, returnFile = false, sseStream }) => {
  const retentionExpiryPromise = getRetentionExpiry(req);
  const { file } = req;
  const appConfig = req.config;
  const source = getFileStrategy(appConfig, { isImage: true });
  const { handleImageUpload } = getStrategyFunctions(source);
  const { file_id, temp_file_id, endpoint } = metadata;
  const fileConfig = mergeFileConfig(appConfig?.fileConfig);
  /* The route resolved the agent's provider before validating, so the same endpoint
   * governs delivery routing here. */
  const configEndpoint = metadata.effectiveEndpoint ?? endpoint;
  const endpointConfig = getEndpointFileConfig({ fileConfig, endpoint: configEndpoint });
  const llmDeliveryPath = resolveUploadLLMDeliveryPath({
    mimeType: file.mimetype,
    endpointConfig,
    fileConfig,
    endpoint: configEndpoint,
    endpointProvider: getCustomEndpointProvider(appConfig?.endpoints?.custom, configEndpoint),
    useResponsesApi: isResponsesApiUpload(metadata.useResponsesApi ?? req.body?.useResponsesApi),
    sttConfigured: isSpeechProviderConfigured(appConfig?.speech?.stt),
  });

  const { filepath, bytes, width, height, storageKey, storageRegion } = await handleImageUpload({
    req,
    file,
    file_id,
    endpoint,
  });
  const storageMetadata = getStorageMetadata({ filepath, source, storageKey, storageRegion });
  /* The object is stored before its record exists, so a failure past this point has to remove
   * it, or no retention or erasure pass can ever find it. */
  const storedCleanup = {
    req,
    logger,
    recordExists: fileRecordExists,
    resolveDeleteFile: () => getStrategyFunctions(source).deleteFile,
    stored: { file_id, filepath, source, storageKey, storageRegion },
  };
  const retentionExpiry = await withStoredUploadCleanup(
    { ...storedCleanup, trackWrite: true },
    () => retentionExpiryPromise,
  );

  const fileInfo = {
    user: req.user.id,
    file_id,
    temp_file_id,
    bytes,
    filepath,
    ...storageMetadata,
    filename: file.originalname,
    context: FileContext.message_attachment,
    source,
    type: `image/${appConfig.imageOutputType}`,
    ...retentionExpiry,
    width,
    height,
    tenantId: req.user.tenantId,
    llmDeliveryPath,
    /* The image route persists through here directly, so the choice has to be recorded
     * on this path too. Absent, a later turn substitutes its own endpoint's mode. */
    metadata: {
      destinationChosen:
        endpointConfig?.legacyFileUploadUX === true || metadata.tool_resource != null,
      ...(`image/${appConfig.imageOutputType}` !== file.mimetype
        ? { routingMimeType: file.mimetype }
        : {}),
    },
  };

  /* Callers asking for the file are converting an image for a record of their own, under
   * a different id. Persisting here would leave that row referenced by nothing while the
   * converted object it points at is the one they go on to use. */
  if (returnFile) {
    return fileInfo;
  }

  const result = await withStoredUploadCleanup(storedCleanup, () =>
    createOwnedFile(fileInfo, true),
  );
  sendUploadSuccess(
    res,
    sseStream,
    'File uploaded and processed successfully',
    result,
    process.env,
  );
};

/**
 * Applies the current strategy for image uploads and
 * returns minimal file metadata, without saving to the database.
 *
 * @param {Object} params - The parameters object.
 * @param {ServerRequest} params.req - The Express request object.
 * @param {FileContext} params.context - The context of the file (e.g., 'avatar', 'image_generation', etc.)
 * @param {boolean} [params.resize=true] - Whether to resize and convert the image to target format. Default is `true`.
 * @param {{ buffer: Buffer, width: number, height: number, bytes: number, filename: string, type: string, file_id: string }} [params.metadata] - Required metadata for the file if resize is false.
 * @returns {Promise<{ filepath: string, filename: string, source: string, type: string}>}
 */
const uploadImageBuffer = (params) =>
  uploadImageBufferWithDeps(params, {
    getRetentionExpiry,
    getFileStrategy,
    getStrategyFunctions,
    getStorageMetadata,
    resizeAndConvert,
    createFile: db.createFile,
    recordExists: fileRecordExists,
    logger,
    createId: v4,
  });

/** Reader-facing names for the destinations an upload can be rejected against. */
const TOOL_RESOURCE_LABELS = {
  [EToolResources.execute_code]: 'the code interpreter',
  [EToolResources.file_search]: 'file search',
  [EToolResources.context]: 'text context',
  [EToolResources.image_edit]: 'image editing',
  [EToolResources.ocr]: 'OCR',
};

const processAgentFileUpload = async ({ req, res, metadata, sseStream }) => {
  const { file } = req;
  const appConfig = req.config;
  const { agent_id, tool_resource, file_id, temp_file_id = null } = metadata;

  let messageAttachment = isMessageFileUpload(metadata.message_file);

  let effectiveToolResource;

  const fileConfig = mergeFileConfig(appConfig?.fileConfig);
  const endpoint = metadata.effectiveEndpoint ?? req.body?.endpoint;
  const endpointConfig = getEndpointFileConfig({ fileConfig, endpoint });

  /* Recorded on the file below, both ways: the endpoint setting can differ on a later
   * turn, but the user's decision about this file does not change with it. An absent
   * marker means a record written before this was tracked, not an inferred destination.
   *
   * A destination is the user's whenever they named one, which the chooser always does
   * and a request naming a tool resource does too. Recording the endpoint mode instead
   * would treat an explicitly sandbox-only upload in unified mode as inferred. */
  const legacyUploadUX = endpointConfig?.legacyFileUploadUX === true;
  const uploadChoiceMetadata = { destinationChosen: legacyUploadUX || tool_resource != null };

  if (agent_id && !tool_resource && !messageAttachment) {
    if (legacyUploadUX) {
      throw new UploadRefusalError('No tool resource provided for agent file upload', 400);
    }
  }

  const { llmDeliveryPath, destination, toolRoleGrants } = await resolveAgentUploadRouting({
    req,
    metadata,
    mimeType: file.mimetype,
    endpoint,
    endpointConfig,
    fileConfig,
    customEndpoints: appConfig?.endpoints?.custom,
    sttConfig: appConfig?.speech?.stt,
    isMessageAttachment: messageAttachment,
    hasAgent: agent_id != null,
    checkCapability,
    resolveRoleGrants: () =>
      resolveToolRoleGrants({
        req,
        getRoleByName: db.getRoleByName,
        context: 'fileUpload',
      }),
  });

  if (destination.rejection === 'no-consumer') {
    throw new UploadRefusalError(
      `Files of type ${file.mimetype} are not sent to the model here, and this conversation has no agent whose tools could read them. Attach it to an agent with the code interpreter or file search enabled, or upload a supported file type.`,
      415,
      { redactedMessage: 'File type is not supported in this conversation' },
    );
  }
  if (destination.rejection === 'context-disabled') {
    throw new UploadRefusalError(
      `Files of type ${file.mimetype} are saved to an agent as extracted text, and the context capability is disabled. Enable it for Agents, or attach the file to a message instead.`,
      403,
      { redactedMessage: 'The context capability is disabled for Agents' },
    );
  }
  if (destination.rejection === 'no-agent-resource') {
    throw new UploadRefusalError(
      `Files of type ${file.mimetype} cannot be saved to an agent on their own. Attach the file to a message, or enable the code interpreter or file search so the agent has somewhere to keep it.`,
      415,
      { redactedMessage: 'File type cannot be saved to an agent on its own' },
    );
  }
  effectiveToolResource = destination.toolResource;

  if (effectiveToolResource && !canToolResourceConsume(effectiveToolResource, file.mimetype)) {
    throw new UploadRefusalError(
      `Files of type ${file.mimetype} cannot be read by ${TOOL_RESOURCE_LABELS[effectiveToolResource] ?? effectiveToolResource}.`,
      415,
      { redactedMessage: 'File type cannot be used with this upload destination' },
    );
  }

  if (!messageAttachment && !agent_id) {
    throw new UploadRefusalError('No agent ID provided for agent file upload', 400);
  }

  const retentionExpiryPromise = getAgentFileRetentionExpiry({
    req,
    messageAttachment,
    tool_resource: effectiveToolResource,
  });
  const agentFileLink =
    !messageAttachment && effectiveToolResource
      ? {
          file_id,
          agent_id,
          tool_resource: effectiveToolResource,
          updatingUserId: req?.user?.id,
          authorizedAgentObjectId: metadata.authorizedAgentObjectId,
        }
      : undefined;

  const convertImageUpload = shouldConvertAgentUploadImage(file.mimetype, tool_resource);
  let fileInfoMetadata;
  const entity_id = messageAttachment === true ? undefined : agent_id;
  const basePath = resolveAgentUploadBasePath(
    mime.getType(file.originalname),
    file.mimetype,
    tool_resource,
  );
  let shouldUploadToCodeEnv = effectiveToolResource === EToolResources.execute_code;
  if (effectiveToolResource === EToolResources.execute_code) {
    const isCodeEnabled =
      (await checkCapability(req, AgentCapabilities.execute_code)) &&
      toolRoleGrants?.runCode === true;
    if (!isCodeEnabled) {
      throw new UploadRefusalError('Code execution is not enabled for Agents', 403);
    }
    /* Only an explicit choice uploads here. A promoted destination has no user decision
     * behind it and the agent's code deployment is resolved per turn, so uploading now
     * would name the default route and be uploaded again at execution, or fail outright
     * where only a stateful deployment exists. Deferred provisioning does it with the
     * route the turn actually runs on. */
    if (tool_resource == null) {
      shouldUploadToCodeEnv = false;
    }
  }

  if (effectiveToolResource === EToolResources.file_search) {
    const isFileSearchEnabled =
      (await checkCapability(req, AgentCapabilities.file_search)) &&
      toolRoleGrants?.fileSearch === true;
    if (!isFileSearchEnabled) {
      throw new UploadRefusalError('File search is not enabled for Agents', 403);
    }
    // Note: File search processing continues to dual storage logic below
  } else if (effectiveToolResource === EToolResources.context) {
    const { file_id, temp_file_id = null } = metadata;
    const getExtractionLogDetails = (error) =>
      getFileExtractionLogDetails({
        filters: appConfig?.filters,
        filename: file.originalname,
        fileId: file_id,
        error,
      });
    const { fileLabel: extractionFileLabel } = getExtractionLogDetails(undefined);

    const storeTextFile = async (text, pdfGaps) => {
      const isImageFile = file.mimetype.startsWith('image');
      const source = getFileStrategy(appConfig, { isImage: isImageFile });
      const { handleFileUpload } = getStrategyFunctions(source);
      const sanitizedUploadFn = createSanitizedUploadWrapper(handleFileUpload);
      const storageResult = await sanitizedUploadFn({
        req,
        file,
        file_id,
        basePath,
        entity_id,
      });
      const { bytes, filename, filepath, embedded, height, width } = storageResult;
      const storedCleanup = {
        req,
        logger,
        recordExists: fileRecordExists,
        resolveDeleteFile: () => getStrategyFunctions(source).deleteFile,
        stored: {
          file_id,
          filepath,
          source,
          embedded,
          ...getStorageMetadata({
            filepath,
            source,
            storageKey: storageResult.storageKey,
            storageRegion: storageResult.storageRegion,
          }),
        },
      };

      const retentionExpiry = await withStoredUploadCleanup(
        { ...storedCleanup, trackWrite: true },
        () => retentionExpiryPromise,
      );
      const fileInfo = {
        ...removeNullishValues({
          text,
          pdfGaps,
          bytes,
          file_id,
          temp_file_id,
          user: req.user.id,
          type: file.mimetype,
          filepath,
          source,
          filename: filename ?? sanitizeFilename(file.originalname),
          model: messageAttachment ? undefined : req.body.model,
          context: messageAttachment ? FileContext.message_attachment : FileContext.agents,
          tenantId: req.user.tenantId,
          embedded,
          height,
          width,
          llmDeliveryPath: 'text',
        }),
        metadata: uploadChoiceMetadata,
        ...retentionExpiry,
      };

      return recordAgentUpload({
        cleanup: storedCleanup,
        link: agentFileLink,
        addLink: db.addAgentResourceFile,
        removeLinks: db.removeAgentResourceFiles,
        createRecord: () => createOwnedFile(fileInfo, true),
      });
    };

    /**
     * @param {object} params
     * @param {string} params.text
     * @param {import('librechat-data-provider').PdfGaps} [params.pdfGaps]
     * @param {boolean} [params.isTranscript]
     * @return {Promise<void>}
     */
    const createTextFile = ({ text, pdfGaps, isTranscript = false }) =>
      persistExtractedTextFile({
        text,
        isTranscript,
        filename: file.originalname,
        filters: appConfig?.filters,
        tempFileId: temp_file_id,
        toolResource: tool_resource,
        res,
        sseStream,
        assertInspectable: assertExtractedTextInspectable,
        hasActiveFieldPolicy: hasActiveFileFieldPolicy,
        extractContent: extractFileContent,
        inspectContent: inspectLargeContent,
        getSignal: () => abortOnClose(res),
        formatBlockResponse: contentFilterBlockResponse,
        sendSuccess: (result) =>
          sendUploadSuccess(
            res,
            sseStream,
            'Agent file uploaded and processed successfully',
            result,
            process.env,
          ),
        store: (validated) => storeTextFile(validated, pdfGaps),
      });

    const fileConfig = mergeFileConfig(appConfig.fileConfig);
    const extractedTextPlan = getUploadExtractedTextPlan({
      endpoint: metadata.endpoint,
      toolResource: effectiveToolResource,
      mimeType: file.mimetype,
      fileConfig,
      ocrConfigured: appConfig?.ocr != null,
      ragConfigured: !!process.env.RAG_API_URL,
    });
    const shouldUseConfiguredOCR = extractedTextPlan === UPLOAD_EXTRACTED_TEXT_PLANS.configuredOCR;
    const shouldUseConfiguredText = extractedTextPlan === UPLOAD_EXTRACTED_TEXT_PLANS.configuredRAG;
    const shouldUseDocumentParser =
      extractedTextPlan === UPLOAD_EXTRACTED_TEXT_PLANS.documentParser;

    const shouldUseOCR = shouldUseConfiguredOCR || shouldUseDocumentParser;

    const resolveDocumentText = () =>
      extractDocumentText({
        response: res,
        configured: shouldUseConfiguredOCR,
        strategy: appConfig?.ocr?.strategy,
        upload: (strategy, signal) =>
          getStrategyFunctions(strategy).handleFileUpload({
            req,
            file,
            loadAuthValues,
            loadOCRAuthValues,
            signal,
          }),
        log: logger,
        details: getExtractionLogDetails,
      });

    if (shouldUseConfiguredOCR && !(await checkCapability(req, AgentCapabilities.ocr))) {
      throw new UploadRefusalError('OCR capability is not enabled for Agents', 403);
    }

    if (shouldUseOCR) {
      const ocrResult = await extractInspectableFileText({
        filters: appConfig?.filters,
        extract: resolveDocumentText,
      });
      if (ocrResult) {
        return await createTextFile(ocrResult);
      }
      throw new Error(
        `Unable to extract text from "${file.originalname}". The document may be image-based and requires an OCR service to process.`,
      );
    }

    const shouldUseSTT = fileConfig.checkType(
      file.mimetype,
      fileConfig.stt?.supportedMimeTypes || [],
    );

    if (shouldUseSTT) {
      const sttService = await STTService.getInstance();
      const { text } = await processAudioFile({ req, file, sttService });
      return await createTextFile({ text, isTranscript: true });
    }

    const shouldUseText = fileConfig.checkType(
      file.mimetype,
      fileConfig.text?.supportedMimeTypes || [],
    );

    if (!shouldUseText) {
      throw new UploadRefusalError(
        `File type ${file.mimetype} is not supported for text parsing.`,
        415,
        { redactedMessage: 'com_error_files_unsupported' },
      );
    }

    const result = await extractContextText({
      mimeType: file.mimetype,
      filename: file.originalname,
      fileLabel: extractionFileLabel,
      shouldUseConfiguredText,
      filters: appConfig?.filters,
      parseText: (allowNativeFallback) =>
        parseText({
          req,
          file,
          file_id,
          allowNativeFallback,
          ragApiUrl: process.env.RAG_API_URL,
          allowWindows1252: fileConfig.text?.allowWindows1252Fallback ?? true,
        }),
      resolveDocumentText,
      extractInspectable: extractInspectableFileText,
      log: logger,
      details: getExtractionLogDetails,
    });
    return await createTextFile(result);
  }

  /* Extracted before storage, which may move the temporary upload the extractors read. */
  const fallback = await resolveUploadFallback({
    req,
    file,
    fileId: file_id,
    deliveryPath: llmDeliveryPath,
    destinationChosen: uploadChoiceMetadata.destinationChosen,
    isMessageAttachment: messageAttachment,
    endpointConfig,
    filters: appConfig?.filters,
    signal: abortOnClose(res),
  });

  // Dual storage pattern for RAG files: Storage + Vector DB
  let storageResult, embeddingResult;
  let storedType = file.mimetype;
  const isImageFile = file.mimetype.startsWith('image');
  const source = getFileStrategy(appConfig, { isImage: isImageFile });

  if (
    effectiveToolResource === EToolResources.file_search &&
    tool_resource === EToolResources.file_search
  ) {
    // FIRST: Upload to Storage for permanent backup (S3/local/etc.)
    const { handleFileUpload } = getStrategyFunctions(source);
    const sanitizedUploadFn = createSanitizedUploadWrapper(handleFileUpload);
    storageResult = await sanitizedUploadFn({
      req,
      file,
      file_id,
      basePath,
      entity_id,
    });

    // SECOND: Upload to Vector DB
    const { uploadVectors } = require('./VectorDB/crud');

    /* Vectors live under the entity that embedded them, and priming asks which namespaces
     * hold them rather than reading the root flag. Omitting it here re-embeds the file on
     * the first search, and aborts that search if RAG is briefly unavailable. */
    fileInfoMetadata = entity_id != null ? { embeddedEntities: [entity_id] } : {};

    embeddingResult = await withStoredUploadCleanup(
      {
        req,
        logger,
        trackWrite: true,
        recordExists: fileRecordExists,
        resolveDeleteFile: () => resolveUploadDeleteFile(source),
        stored: {
          file_id,
          source,
          /* The embed request may commit before its response is lost; deleting is idempotent. */
          embedded: true,
          metadata: fileInfoMetadata,
          filepath: storageResult.filepath,
          ...getStorageMetadata({
            filepath: storageResult.filepath,
            source,
            storageKey: storageResult.storageKey,
            storageRegion: storageResult.storageRegion,
          }),
        },
      },
      () =>
        uploadVectors({
          req,
          file,
          file_id,
          entity_id,
        }),
    );
  } else if (convertImageUpload) {
    /* The conversion is this file's storage step. Uploading the original first left a
     * second object nothing references, and the record's size and dimensions describing
     * bytes that were replaced. Only the storage fields are kept: the record below is
     * built here, and its filename goes through the sanitizer. */
    const converted = await processImageFile({
      req,
      file,
      metadata: { file_id },
      returnFile: true,
    });
    storedType = converted.type ?? storedType;
    storageResult = {
      bytes: converted.bytes,
      filepath: converted.filepath,
      storageKey: converted.storageKey,
      storageRegion: converted.storageRegion,
      height: converted.height,
      width: converted.width,
    };
  } else {
    // Standard single storage for non-RAG files
    const { handleFileUpload } = getStrategyFunctions(source);
    const sanitizedUploadFn = createSanitizedUploadWrapper(handleFileUpload);
    storageResult = await sanitizedUploadFn({
      req,
      file,
      file_id,
      basePath,
      entity_id,
    });
  }

  if (shouldUploadToCodeEnv) {
    const { handleFileUpload: uploadCodeEnvFile } = getStrategyFunctions(FileSources.execute_code);
    const { getDownloadStream } = getStrategyFunctions(source);
    if (!getDownloadStream && source !== FileSources.local) {
      throw new Error(`No download stream available for ${source} storage`);
    }
    /* Upload from the persisted representation. Images have already been converted here,
     * so both the bytes and extension advertised to the sandbox describe the same file. */
    const downloadPath = storageResult.storageKey ?? storageResult.filepath;
    const codeKind = messageAttachment === true ? 'user' : 'agent';
    const codeId = messageAttachment === true ? req.user.id : agent_id;
    const sandboxFilename = resolveSandboxFilename(sanitizeFilename(file.originalname), storedType);
    const uploadOptions = getCodeApiUploadOptions(req, 'default');
    let uploaded;
    try {
      uploaded = await withCodeApiUploadRecovery({
        registry: uploadRegistry,
        scope: uploadOptions.scope,
        concurrency: uploadOptions.concurrency,
        label: `uploading "${sandboxFilename}" to the code environment`,
        budget: createCodeApiRateLimitBudget(uploadOptions.retryWaitMs),
        onWait: (waitMs) =>
          logger.warn(
            `[processAgentFileUpload] Rate-limited Code API upload; retrying in ${waitMs}ms`,
          ),
        openSource: () =>
          getDownloadStream
            ? getDownloadStream(req, downloadPath)
            : Promise.resolve(fs.createReadStream(file.path)),
        upload: (stream) =>
          uploadCodeEnvFile({
            req,
            stream,
            filename: sandboxFilename,
            kind: codeKind,
            id: codeId,
          }),
      });
    } catch (error) {
      const { deleteFile } = getStrategyFunctions(source);
      if (deleteFile) {
        try {
          await deleteFile(req, {
            file_id,
            filepath: storageResult.filepath,
            storageKey: storageResult.storageKey,
            storageRegion: storageResult.storageRegion,
            source,
          });
        } catch (cleanupError) {
          logger.error('[processAgentFileUpload] Failed to clean up stored file', cleanupError);
        }
      }
      throw error;
    }
    fileInfoMetadata = mergeCodeEnvRef(undefined, {
      kind: codeKind,
      id: codeId,
      storage_session_id: uploaded.storage_session_id,
      file_id: uploaded.file_id,
      executionProfile: 'default',
      provisionedAt: Date.now(),
    });
  }

  let {
    bytes,
    filename,
    filepath: _filepath,
    storageKey: _storageKey,
    storageRegion: _storageRegion,
    height,
    width,
  } = storageResult;
  // For RAG files, use embedding result; for others, use storage result
  let embedded = storageResult.embedded;
  if (
    effectiveToolResource === EToolResources.file_search &&
    tool_resource === EToolResources.file_search
  ) {
    embedded = embeddingResult?.embedded;
    filename = embeddingResult?.filename || filename;
  }

  let filepath = _filepath;
  let storageMetadata = getStorageMetadata({
    filepath,
    source,
    storageKey: _storageKey,
    storageRegion: _storageRegion,
  });

  const storedCleanup = {
    req,
    logger,
    recordExists: fileRecordExists,
    resolveDeleteFile: () => resolveUploadDeleteFile(source),
    stored: { file_id, filepath, source, embedded, metadata: fileInfoMetadata, ...storageMetadata },
  };
  const retentionExpiry = await withStoredUploadCleanup(
    { ...storedCleanup, trackWrite: true },
    () => retentionExpiryPromise,
  );
  const fileInfo = {
    ...removeNullishValues({
      user: req.user.id,
      file_id,
      temp_file_id,
      bytes,
      filepath,
      ...storageMetadata,
      filename: filename ?? sanitizeFilename(file.originalname),
      context: messageAttachment ? FileContext.message_attachment : FileContext.agents,
      model: messageAttachment ? undefined : req.body.model,
      metadata: {
        ...(fileInfoMetadata ?? {}),
        ...uploadChoiceMetadata,
        /* The route was resolved against the upload's own type, and delivery re-resolves
         * it later. Conversion changes `type`, so without this the second answer is drawn
         * from a format the administrator never configured a route for. */
        ...(storedType !== file.mimetype ? { routingMimeType: file.mimetype } : {}),
      },
      type: storedType,
      embedded,
      source,
      height,
      width,
      tenantId: req.user.tenantId,
      llmDeliveryPath,
      text: fallback.text,
      pdfGaps: fallback.pdfGaps,
    }),
    ...retentionExpiry,
  };

  const result = await recordAgentUpload({
    cleanup: storedCleanup,
    link: agentFileLink,
    addLink: db.addAgentResourceFile,
    removeLinks: db.removeAgentResourceFiles,
    createRecord: () => createOwnedFile(fileInfo, true),
  });

  sendUploadSuccess(
    res,
    sseStream,
    'Agent file uploaded and processed successfully',
    result,
    process.env,
    fallback.warning,
  );
};

function saveBase64Image(url, params) {
  return saveBase64ImageWithDeps(url, params, {
    getRetentionExpiry,
    getFileStrategy,
    getStrategyFunctions,
    getStorageMetadata,
    resizeImageBuffer,
    getExtension: (type) => mime.getExtension(type),
    createFile: db.createFile,
    recordExists: fileRecordExists,
    logger,
    createId: v4,
  });
}

/**
 * Filters a file based on its size and the endpoint origin.
 *
 * @param {Object} params - The parameters for the function.
 * @param {ServerRequest} params.req - The request object from Express.
 * @param {string} [params.req.endpoint]
 * @param {string} [params.req.file_id]
 * @param {number} [params.req.width]
 * @param {number} [params.req.height]
 * @param {number} [params.req.version]
 * @param {boolean} [params.image] - Whether the file expected is an image.
 * @param {boolean} [params.isAvatar] - Whether the file expected is a user or entity avatar.
 * @returns {void}
 *
 * @throws {Error} If a file exception is caught (invalid file size or type, lack of metadata).
 */
/**
 * @param {object} params
 * @param {ServerRequest} params.req
 * @param {boolean} [params.image]
 * @param {boolean} [params.isAvatar]
 * @param {string} [params.endpoint] Effective endpoint for this upload. Agent uploads
 *   arrive as `agents` but route by the agent's own provider, so validation has to be
 *   told which configuration governs, or it admits files the provider rejects and
 *   rejects files the provider allows.
 */
function filterFile({ req, image, isAvatar, endpoint: endpointOverride }) {
  const { file } = req;
  const {
    endpoint: requestEndpoint,
    endpointType: requestEndpointType,
    file_id,
    width,
    height,
  } = req.body;
  const endpoint = endpointOverride ?? requestEndpoint;
  /* getEndpointFileConfig consults endpointType ahead of endpoint, so a composer upload
   * carrying `agents` would keep the Agents policy and shadow the provider the override
   * names. The override replaces both or neither. */
  const endpointType = endpointOverride != null ? undefined : requestEndpointType;

  if (!file_id && !isAvatar) {
    throw new UploadRefusalError('No file_id provided', 400);
  }

  if (file.size === 0) {
    throw new UploadRefusalError('com_error_files_empty', 400);
  }

  /* parse to validate api call, throws refusal on fail */
  if (!isAvatar && !isUUID.safeParse(file_id).success) {
    throw new UploadRefusalError('Invalid file_id provided', 400);
  }

  if (!endpoint && !isAvatar) {
    throw new UploadRefusalError('No endpoint provided', 400);
  }

  const appConfig = req.config;
  const fileConfig = mergeFileConfig(appConfig.fileConfig);

  const endpointFileConfig = getEndpointFileConfig({
    endpoint,
    fileConfig,
    endpointType,
  });
  if (isAvatar !== true && endpointFileConfig?.disabled === true) {
    throw new UploadRefusalError(`File uploads are disabled for ${endpoint} endpoint`, 403, {
      redactedMessage: 'com_ui_attach_error_disabled',
    });
  }
  const fileSizeLimit =
    isAvatar === true ? fileConfig.avatarSizeLimit : endpointFileConfig.fileSizeLimit;

  if (file.size > fileSizeLimit) {
    throw new UploadRefusalError(
      `File size limit of ${fileSizeLimit / megabyte} MB exceeded for ${
        isAvatar ? 'avatar upload' : `${endpoint} endpoint`
      }`,
      413,
      { redactedMessage: 'com_error_files_server_size_limit' },
    );
  }

  const isSupportedMimeType = fileConfig.checkType(
    file.mimetype,
    endpointFileConfig.supportedMimeTypes,
  );

  if (!isSupportedMimeType) {
    throw new UploadRefusalError('com_error_files_unsupported', 415);
  }

  if (!image || isAvatar === true) {
    return;
  }

  if (!width) {
    throw new UploadRefusalError('No width provided', 400);
  }

  if (!height) {
    throw new UploadRefusalError('No height provided', 400);
  }
}

module.exports = {
  filterFile,
  processFileURL,
  saveBase64Image,
  processImageFile,
  uploadImageBuffer,
  readRemoteFileBuffer,
  sweepExpiredFiles,
  startExpiredFileSweep,
  processDeleteRequest,
  hasStoredFile,
  deleteAgentWithFiles,
  processAgentFileUpload,
};
