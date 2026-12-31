const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const {
  formLimits,
  sanitizeFilename,
  createCustomError,
  prepareStagingDir,
  withStagingCleanup,
  checkUploadFileFilter,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { mergeFileConfig, inferMimeType } = require('librechat-data-provider');
const { getAppConfig } = require('~/server/services/Config');

const createDiskStorage = ({ uniqueTempPath = false } = {}) =>
  multer.diskStorage({
    destination: function (req, file, cb) {
      const appConfig = req.config;
      const root = path.join(appConfig.paths.uploads, 'temp', req.user.id);
      let outputPath;
      try {
        outputPath = prepareStagingDir(root, file, uniqueTempPath);
      } catch (error) {
        logger.error(
          `Failed to prepare upload directory: ${error instanceof Error ? error.message : String(error)}`,
        );
        const uploadError = createCustomError(500, 'Failed to prepare upload directory');
        uploadError.cause = error;
        return cb(uploadError);
      }
      cb(null, outputPath);
    },
    filename: function (req, file, cb) {
      req.file_id = crypto.randomUUID();
      try {
        file.originalname = decodeURIComponent(file.originalname);
      } catch {
        return cb(createCustomError(400, 'Invalid filename encoding'));
      }
      const sanitizedFilename = sanitizeFilename(file.originalname);
      const stagedFilename = uniqueTempPath
        ? sanitizeFilename(`${req.file_id}-${sanitizedFilename}`)
        : sanitizedFilename;
      cb(null, stagedFilename);
    },
  });

const createStorage = (options) => withStagingCleanup(createDiskStorage(options));

const storage = createStorage();

const importFileFilter = (req, file, cb) => {
  if (file.mimetype === 'application/json') {
    cb(null, true);
  } else if (path.extname(file.originalname).toLowerCase() === '.json') {
    cb(null, true);
  } else {
    cb(createCustomError(415, 'Only JSON files are allowed'), false);
  }
};

const normalizeUploadMimeType = (file) => {
  const mimeType = inferMimeType(file.originalname || '', file.mimetype || '');
  if (mimeType && file.mimetype !== mimeType) {
    file.mimetype = mimeType;
  }
  return mimeType;
};

/**
 *
 * @param {import('librechat-data-provider').FileConfig | undefined} customFileConfig
 */
const createFileFilter = (customFileConfig, resolveEndpoint) => {
  /**
   * @param {ServerRequest} req
   * @param {Express.Multer.File}
   * @param {import('multer').FileFilterCallback} cb
   */
  const fileFilter = (req, file, cb) => {
    if (!file) {
      return cb(createCustomError(400, 'No file provided'), false);
    }

    const mimeType = normalizeUploadMimeType(file);
    const resolved = resolveEndpoint?.(req);
    const refusal = checkUploadFileFilter({
      originalUrl: req.originalUrl,
      endpoint: resolved?.endpoint ?? req.body.endpoint,
      endpointType: resolved?.endpointType ?? req.body.endpointType,
      mimeType,
      reportedMimeType: file.mimetype,
      customFileConfig,
    });
    if (refusal) {
      return cb(refusal, false);
    }

    cb(null, true);
  };

  return fileFilter;
};

const createMulterInstance = async (options = {}) => {
  const { resolveEndpoint, uniqueTempPath = false } = options;
  const appConfig = Object.prototype.hasOwnProperty.call(options, 'fileConfig')
    ? null
    : await getAppConfig();
  const fileConfig = mergeFileConfig(options.fileConfig ?? appConfig?.fileConfig);
  const fileFilter = createFileFilter(fileConfig, resolveEndpoint);
  return multer({
    storage: uniqueTempPath ? createStorage({ uniqueTempPath: true }) : storage,
    fileFilter,
    limits: formLimits({
      fieldSize: options.fieldSize,
      fileSize: fileConfig.serverFileSizeLimit,
    }),
  });
};

module.exports = {
  createMulterInstance,
  createStorage,
  storage,
  importFileFilter,
  createFileFilter,
};
