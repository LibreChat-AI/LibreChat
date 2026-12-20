const express = require('express');
const { Permissions } = require('librechat-data-provider');
const {
  createFileResponder,
  createProjectHandlers,
  isRagEnabled,
  requireProjectsPermission,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { cleanFileName, getContentDisposition } = require('~/server/utils/files');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { checkBan, configMiddleware, requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();
const handlers = createProjectHandlers({
  isRagEnabled: () => isRagEnabled(process.env.RAG_API_URL),
  listChatProjects: db.listChatProjects,
  createChatProject: db.createChatProject,
  getChatProjectGrant: db.getChatProjectGrant,
  hasCapability,
  recordAuditEntry: db.recordAuditEntry,
  getUserNames: db.getUserNames,
  releaseLostChats: db.releaseLostChats,
  listSharedChatProjects: db.listSharedChatProjects,
  countChatProjectShares: db.countChatProjectShares,
  updateChatProject: db.updateChatProject,
  deleteChatProject: db.deleteChatProject,
  assignConversationToProject: db.assignConversationToProject,
  addChatProjectFile: db.addChatProjectFile,
  removeChatProjectFile: db.removeChatProjectFile,
  getProjectFiles: db.getProjectFiles,
  serveFile: createFileResponder({ cleanFileName, getStrategyFunctions, getContentDisposition }),
  getAvailableProjectFiles: db.getAvailableProjectFiles,
});
const checkProjectsUse = requireProjectsPermission(Permissions.USE, db);
const checkProjectsCreate = requireProjectsPermission(Permissions.CREATE, db);

router.use(requireJwtAuth);
router.use(checkBan);
router.use(checkProjectsUse);
router.get('/', configMiddleware, handlers.listProjects);
router.post('/', checkProjectsCreate, configMiddleware, handlers.createProject);
router.put('/conversations/:conversationId', handlers.assignConversationToProject);
router.get('/:projectId/files/available', handlers.listAvailableProjectFiles);
router.get('/:projectId/files', handlers.listProjectFiles);
router.post('/:projectId/files', configMiddleware, handlers.addProjectFile);
router.get('/:projectId/files/:fileId', configMiddleware, handlers.openProjectFile);
router.delete('/:projectId/files/:fileId', handlers.removeProjectFile);
router.get('/:projectId', handlers.getProject);
router.patch('/:projectId', configMiddleware, handlers.updateProject);
router.delete('/:projectId', configMiddleware, handlers.deleteProject);

module.exports = router;
