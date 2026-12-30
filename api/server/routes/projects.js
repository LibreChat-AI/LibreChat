const express = require('express');
const { Permissions } = require('librechat-data-provider');
const {
  createFileResponder,
  createProjectHandlers,
  createProjectHandOver,
  createProjectChatHandlers,
  isRagEnabled,
  requireFileViewer,
  requireProjectsPermission,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { cleanFileName, getContentDisposition } = require('~/server/utils/files');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { checkBan, configMiddleware, requireJwtAuth } = require('~/server/middleware');
const optionalShareFileAuth = require('~/server/middleware/optionalShareFileAuth');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const { createForkLimiters, createShareLimiters } = require('~/server/middleware/limiters');
const { forkSharedConversation } = require('~/server/utils/import/fork');
const { grantPermission } = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config/app');
const db = require('~/models');

const router = express.Router();
const serveFile = createFileResponder({
  cleanFileName,
  getStrategyFunctions,
  getContentDisposition,
});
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
  serveFile,
  getAvailableProjectFiles: db.getAvailableProjectFiles,
});
const { handOver, countShared } = createProjectHandOver({ ...db, grantPermission, getAppConfig });
const checkProjectsUse = requireProjectsPermission(Permissions.USE, db);
const checkProjectsCreate = requireProjectsPermission(Permissions.CREATE, db);
const checkShareChats = requireProjectsPermission(Permissions.SHARE_CHATS, db);
const chats = createProjectChatHandlers({
  serveFile,
  getAppConfig,
  getFiles: db.getFiles,
  getUserNames: db.getUserNames,
  continueChat: forkSharedConversation,
  getChatProjectGrant: db.getChatProjectGrant,
  shareProjectChat: db.shareProjectChat,
  getProjectChat: db.getProjectChat,
  getProjectChatStatus: db.getProjectChatStatus,
  getProjectChatFile: db.getProjectChatFile,
  getProjectChatSnapshot: db.getProjectChatSnapshot,
  listProjectChats: db.listProjectChats,
  stopProjectChat: db.stopProjectChat,
  findShareConversationRetention: db.findShareConversationRetention,
});
const { forkIpLimiter, forkUserLimiter } = createForkLimiters();
const { shareIpLimiter, shareUserLimiter } = createShareLimiters();

/** Before the sign-in below: an `<img>` sends no token, so these also take the cookie. */
const openSharedFile = [
  optionalJwtAuth,
  optionalShareFileAuth,
  requireFileViewer,
  (req, res, next) => checkBan(req, res, next, null),
  checkProjectsUse,
  configMiddleware,
];
router.get('/:projectId/chats/:chatId/files/:fileId/preview', openSharedFile, chats.previewFile);
router.get('/:projectId/chats/:chatId/files/:fileId/download', openSharedFile, chats.downloadFile);
router.get('/:projectId/chats/:chatId/files/:fileId', openSharedFile, chats.openFile);

router.use(requireJwtAuth);
/** Also for somebody who may not use projects any more: theirs still go with their account. */
router.get('/owned/shared', countShared);
router.use(checkProjectsUse);
router.get('/', configMiddleware, handlers.listProjects);
router.post('/', checkProjectsCreate, configMiddleware, handlers.createProject);
router.put('/conversations/:conversationId', handlers.assignConversationToProject);
router.get('/conversations/:conversationId/share', configMiddleware, chats.getStatus);
router.get('/:projectId/chats', chats.listChats);
router.put(
  '/:projectId/chats',
  shareIpLimiter,
  shareUserLimiter,
  checkShareChats,
  configMiddleware,
  chats.shareChat,
);
router.get(
  '/:projectId/chats/:chatId',
  shareIpLimiter,
  shareUserLimiter,
  configMiddleware,
  chats.openChat,
);
router.delete('/:projectId/chats/:chatId', chats.stopChat);
router.post(
  '/:projectId/chats/:chatId/continue',
  forkIpLimiter,
  forkUserLimiter,
  configMiddleware,
  chats.continueChat,
);
router.get('/:projectId/files/available', handlers.listAvailableProjectFiles);
router.get('/:projectId/files', handlers.listProjectFiles);
router.post('/:projectId/files', configMiddleware, handlers.addProjectFile);
router.get('/:projectId/files/:fileId', configMiddleware, handlers.openProjectFile);
router.delete('/:projectId/files/:fileId', handlers.removeProjectFile);
router.post('/:projectId/owner', handOver);
router.get('/:projectId', handlers.getProject);
router.patch('/:projectId', configMiddleware, handlers.updateProject);
router.delete('/:projectId', configMiddleware, handlers.deleteProject);

module.exports = router;
