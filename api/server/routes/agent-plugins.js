const express = require('express');
const { generateCheckAccess, restoreTenantContextFromReq } = require('@librechat/api');
const { PermissionTypes, Permissions } = require('librechat-data-provider');
const { createFileLimiters } = require('~/server/middleware/limiters/uploadLimiters');
const { requireJwtAuth, strictConfigMiddleware } = require('~/server/middleware');
const { pluginHandlers: handlers } = require('~/server/services/AgentPlugins');
const { getRoleByName } = require('~/models');

const router = express.Router();

const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();
const checkAccess = (...permissions) =>
  generateCheckAccess({ permissionType: PermissionTypes.PLUGINS, permissions, getRoleByName });
const checkCreate = checkAccess(Permissions.USE, Permissions.CREATE);

/** For routes that read a package: a ZIP file, or the address of a repository as JSON. */
const receive = [
  checkCreate,
  fileUploadIpLimiter,
  fileUploadUserLimiter,
  handlers.readUpload,
  restoreTenantContextFromReq,
];

router.use(requireJwtAuth);
router.use(strictConfigMiddleware);
router.use(checkAccess(Permissions.USE));

router.get('/', handlers.list);
router.post('/', receive, handlers.add);
router.post('/preview', receive, handlers.preview);
router.get('/:id', handlers.get);
router.delete('/:id', handlers.remove);
router.get('/:id/skills/:name', handlers.getSkill);
router.put('/:id/install', handlers.saveInstall);
router.delete('/:id/install', handlers.removeInstall);
router.post('/:id/preview', receive, handlers.previewUpdate);
router.post('/:id/versions', receive, handlers.update);

module.exports = router;
