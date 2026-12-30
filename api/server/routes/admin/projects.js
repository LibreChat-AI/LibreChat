const express = require('express');
const { createProjectHandOver } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { hasCapability, requireCapability } = require('~/server/middleware/roles/capabilities');
const { grantPermission } = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config/app');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireManageProjects = requireCapability(SystemCapabilities.MANAGE_PROJECTS);

const handlers = createProjectHandOver({ ...db, hasCapability, grantPermission, getAppConfig });

router.use(requireJwtAuth, requireAdminAccess, requireManageProjects);

router.get('/', handlers.listOwned);
router.get('/:projectId/people', handlers.listPeople);
router.post('/:projectId/owner', handlers.handOverManaged);

module.exports = router;
