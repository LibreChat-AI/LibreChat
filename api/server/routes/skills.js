const path = require('path');
const axios = require('axios');
const multer = require('multer');
const express = require('express');
const {
  createImportHandler,
  createSkillRepoDownload,
  createSkillUploadHandler,
  createSkillBlobReserver,
  createSkillBufferWriter,
  createSkillStorageResolver,
  generateCheckAccess,
  restoreTenantContextFromReq,
  skillImportMultipartLimits,
  skillFileMultipartLimits,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const {
  PermissionBits,
  PermissionTypes,
  Permissions,
  mergeFileConfig,
} = require('librechat-data-provider');
const {
  createSkill,
  getSkillById,
  upsertSkillFile,
  getSkillFileByPath,
  reserveSkillUploadIntent,
  transitionSkillUploadIntent,
  getRoleByName,
} = require('~/models');
const { requireJwtAuth, canAccessSkillResource } = require('~/server/middleware');
const { grantPermission } = require('~/server/services/PermissionService');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { createFileLimiters } = require('~/server/middleware/limiters/uploadLimiters');
const { maybeRunGitHubSkillSyncForRequest } = require('~/server/services/Skills/sync');
const { deleteSkillForLegacy } = require('~/server/services/Skills/deletion');
const configMiddleware = require('~/server/middleware/config/app');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');

const router = express.Router();
const reserveSkillBlobForConfig = createSkillBlobReserver({
  getFileStrategy,
  getStrategyFunctions,
});
const resolveSkillStorageForConfig = createSkillStorageResolver({
  getFileStrategy,
  getStrategyFunctions,
});
const saveSkillBuffer = createSkillBufferWriter({ getStrategyFunctions });

// ---------------------------------------------------------------------------
// Multer: memory storage for skill imports (zip processed in-memory)
// ---------------------------------------------------------------------------
const ALLOWED_EXTENSIONS = new Set(['.md', '.zip', '.skill']);
const MAX_IMPORT_SIZE = 50 * 1024 * 1024; // 50 MB

const memoryStorage = multer.memoryStorage();
// Browsers send multipart filenames as raw UTF-8, and multer assumes latin1 unless told otherwise.
const defParamCharset = 'utf8';

function getSkillImportSizeLimit(req) {
  const fileConfig = mergeFileConfig(req.config?.fileConfig);
  return fileConfig.skills?.fileSizeLimit ?? MAX_IMPORT_SIZE;
}

const skillImportFilter = (_req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(ext)) {
    cb(null, true);
  } else {
    // N.B. The error handler at the bottom of this file matches this "Only " prefix.
    cb(new Error('Only .md, .zip, and .skill files are allowed'), false);
  }
};

const skillUpload = (req, res, next) =>
  multer({
    storage: memoryStorage,
    defParamCharset,
    fileFilter: skillImportFilter,
    limits: skillImportMultipartLimits(getSkillImportSizeLimit(req)),
  }).single('file')(req, res, next);

// Per-file upload (for adding individual files to an existing skill)
const singleFileUpload = multer({
  storage: memoryStorage,
  defParamCharset,
  limits: skillFileMultipartLimits(),
});

// ---------------------------------------------------------------------------
// Role-based capability gates
// ---------------------------------------------------------------------------
const checkSkillAccess = generateCheckAccess({
  permissionType: PermissionTypes.SKILLS,
  permissions: [Permissions.USE],
  getRoleByName,
});
const checkSkillCreate = generateCheckAccess({
  permissionType: PermissionTypes.SKILLS,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName,
});

// ---------------------------------------------------------------------------
// Rate limiters (reuse existing file upload limiters)
// ---------------------------------------------------------------------------
const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();

router.use(requireJwtAuth);
router.use(configMiddleware);
router.use(checkSkillAccess);

// ---------------------------------------------------------------------------
// CRUD handlers
// ---------------------------------------------------------------------------
const { getSkillsHandlers } = require('~/server/services/Skills/handlers');
const handlers = getSkillsHandlers();

// ---------------------------------------------------------------------------
// File storage helper: resolve the active strategy's saveBuffer
// ---------------------------------------------------------------------------
const resolveSkillStorage = (req, options) => resolveSkillStorageForConfig(req.config, options);

// ---------------------------------------------------------------------------
// Import handler (zip/md/skill → create skill + files)
// ---------------------------------------------------------------------------
const importDeps = {
  limits: (req) => ({
    maxZipBytes: getSkillImportSizeLimit(req),
  }),
  createSkill,
  getSkillById,
  deleteSkill: deleteSkillForLegacy,
  upsertSkillFile,
  getSkillFileByPath,
  reserveSkillUploadIntent,
  transitionSkillUploadIntent,
  reserveBlob: (req, options) => reserveSkillBlobForConfig(req.config, options),
  saveBuffer: (_req, options) => saveSkillBuffer(options),
  deleteFile: (req, file) => {
    const { deleteFile } = getStrategyFunctions(file.source);
    if (!deleteFile) throw new Error(`Skill storage backend ${file.source} cannot delete files`);
    return deleteFile(req, file);
  },
  grantPermission,
};

// ---------------------------------------------------------------------------
// Per-file upload handler (add a single file to an existing skill)
// ---------------------------------------------------------------------------
const uploadFileHandler = createSkillUploadHandler({
  getSkillById,
  getSkillFileByPath,
  upsertSkillFile,
  resolveStorage: resolveSkillStorage,
  getStrategyFunctions,
  reserveSkillUploadIntent,
  transitionSkillUploadIntent,
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function maybeStartRequestSkillSync(req, _res, next) {
  try {
    await maybeRunGitHubSkillSyncForRequest(req);
  } catch (error) {
    logger.error('[GET /skills] Failed to start request-scoped skill sync:', error);
  }
  next();
}

// Import: accepts .md / .zip / .skill via multipart
router.post(
  '/import',
  checkSkillCreate,
  fileUploadIpLimiter,
  fileUploadUserLimiter,
  skillUpload,
  restoreTenantContextFromReq,
  createImportHandler(importDeps),
);

router.post(
  '/import/github',
  checkSkillCreate,
  fileUploadIpLimiter,
  fileUploadUserLimiter,
  createImportHandler({ ...importDeps, download: createSkillRepoDownload(axios) }),
);

router.get('/', maybeStartRequestSkillSync, handlers.list);
router.post('/', checkSkillCreate, handlers.create);

router.get(
  '/:id',
  canAccessSkillResource({ requiredPermission: PermissionBits.VIEW }),
  handlers.get,
);

router.patch(
  '/:id',
  checkSkillCreate,
  canAccessSkillResource({ requiredPermission: PermissionBits.EDIT }),
  handlers.patch,
);

router.delete(
  '/:id',
  checkSkillCreate,
  canAccessSkillResource({ requiredPermission: PermissionBits.DELETE }),
  handlers.delete,
);

router.get(
  '/:id/files',
  canAccessSkillResource({ requiredPermission: PermissionBits.VIEW }),
  handlers.listFiles,
);

// Revisions belong to the skill's author: the handlers answer anyone else as for a missing skill
// (`canManageSkills` must not grant them). The author still needs live access, so an author whose
// grant was removed loses them like the skill itself.
const canViewSkill = canAccessSkillResource({ requiredPermission: PermissionBits.VIEW });
const canEditSkill = canAccessSkillResource({ requiredPermission: PermissionBits.EDIT });
router.get('/:id/revisions', canViewSkill, handlers.listRevisions);
router.get('/:id/revisions/:revisionId', canViewSkill, handlers.getRevision);
router.post(
  '/:id/revisions/:revisionId/restore',
  checkSkillCreate,
  canEditSkill,
  handlers.restoreRevision,
);
router.delete(
  '/:id/revisions/:revisionId',
  checkSkillCreate,
  canEditSkill,
  handlers.deleteRevision,
);

// Suggestions are edits an agent queued in automatic mode; they are the author's like revisions.
router.get('/:id/suggestions', canViewSkill, handlers.listSuggestions);
router.get('/:id/suggestions/:suggestionId', canViewSkill, handlers.getSuggestion);
router.post(
  '/:id/suggestions/:suggestionId/approve',
  checkSkillCreate,
  canEditSkill,
  handlers.approveSuggestion,
);
router.delete(
  '/:id/suggestions/:suggestionId',
  checkSkillCreate,
  canEditSkill,
  handlers.dismissSuggestion,
);

// Legacy upload and revision-checked editing. Older servers have no POST wildcard route.
router.post(
  ['/:id/files', '/:id/files/*relativePath'],
  checkSkillCreate,
  canAccessSkillResource({ requiredPermission: PermissionBits.EDIT }),
  fileUploadIpLimiter,
  fileUploadUserLimiter,
  singleFileUpload.single('file'),
  restoreTenantContextFromReq,
  uploadFileHandler,
);

// Wildcard splat (`*relativePath`) captures nested skill paths (e.g.
// `references/guide.md`) whether the client sends an encoded `%2F` or a proxy
// has already decoded it to a literal slash. A single `:relativePath` segment
// 404s in the latter case, which is why nested files failed behind proxies.
router.get(
  '/:id/files/*relativePath',
  canAccessSkillResource({ requiredPermission: PermissionBits.VIEW }),
  handlers.downloadFile,
);

router.delete(
  '/:id/files/*relativePath',
  checkSkillCreate,
  canAccessSkillResource({ requiredPermission: PermissionBits.EDIT }),
  handlers.deleteFile,
);

// Multer + file-filter error handler — surface as 400, forward everything else

router.use((err, _req, res, next) => {
  if (err && (err.name === 'MulterError' || err.message?.startsWith('Only '))) {
    return res.status(400).json({ error: err.message });
  }
  return next(err);
});

module.exports = router;
