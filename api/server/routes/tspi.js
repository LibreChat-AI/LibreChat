const multer = require('multer');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const {
  TspiReportError,
  openTspiPatient,
  tspiActionError,
  tspiUploadLimits,
  listTspiKnowledge,
  addTspiWebDomain,
  listTspiWebDomains,
  updateTspiWebDomain,
  uploadTspiDocument,
  uploadTspiKnowledge,
  generateCheckAccess,
  createTspiReportPdf,
  createTspiBrainClient,
  decideTspiConfirmation,
  createTspiUsersHandlers,
  brainProvisioningConfigFromEnv,
} = require('@librechat/api');
const { SystemRoles } = require('librechat-data-provider');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const { deleteUserAccount } = require('~/server/controllers/UserController');
const { getAppConfig } = require('~/server/services/Config');
const checkAdmin = require('~/server/middleware/roles/admin');
const db = require('~/models');

const router = express.Router();

const ERROR_STATUS = { invalid_id: 400, not_found: 404, forbidden: 403, unavailable: 502 };

const checkMCPUse = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});

/** Same ownership rule as `validateConvoAccess`. */
const actionDeps = {
  ownsConversation: async (userId, conversationId) => {
    const convo = await db.searchConversation(conversationId, '-messages');
    return Boolean(convo) && convo.user === userId;
  },
};

router.get(
  '/reports/:reportId/pdf',
  requireJwtAuth,
  configMiddleware,
  checkMCPUse,
  async (req, res) => {
    try {
      const { filename, buffer } = await createTspiReportPdf(
        req.params.reportId,
        createTspiBrainClient(req.user),
      );
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(buffer);
    } catch (error) {
      if (error instanceof TspiReportError) {
        logger.warn(`[TSPI PDF] ${error.code} for report ${req.params.reportId}: ${error.message}`);
        return res.status(ERROR_STATUS[error.code] ?? 502).json({ error: error.code });
      }
      logger.error('[TSPI PDF] Failed to build report PDF', error);
      return res.status(502).json({ error: 'unavailable' });
    }
  },
);

router.post(
  '/confirmations/:confirmationId',
  requireJwtAuth,
  configMiddleware,
  checkMCPUse,
  async (req, res) => {
    try {
      const result = await decideTspiConfirmation(
        req.user,
        { ...req.body, confirmationId: req.params.confirmationId },
        actionDeps,
      );
      return res.status(200).json(result);
    } catch (error) {
      const { status, body } = tspiActionError(error);
      logger.warn(`[TSPI confirm] ${req.params.confirmationId}: ${status} ${body.error}`);
      return res.status(status).json(body);
    }
  },
);

router.post(
  '/chat-context/open',
  requireJwtAuth,
  configMiddleware,
  checkMCPUse,
  async (req, res) => {
    try {
      return res.status(200).json(await openTspiPatient(req.user, req.body, actionDeps));
    } catch (error) {
      const { status, body } = tspiActionError(error);
      logger.warn(`[TSPI open] ${status} ${body.error}`);
      return res.status(status).json(body);
    }
  },
);

/**
 * One file in memory (never on disk), up to `tspi.uploads.maxBytes`. Logic and checks live in
 * `uploadTspiDocument` / `uploadTspiKnowledge` (packages/api/src/tspi/upload.ts).
 */
const oneFile = (req, res, next) => {
  const { maxBytes } = tspiUploadLimits(req.config?.tspi);
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } }).single(
    'file',
  )(req, res, (error) => {
    if (!error) {
      return next();
    }
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'too_large' : 'invalid' });
  });
};

const uploadRoute = (label, upload) => async (req, res) => {
  try {
    const limits = tspiUploadLimits(req.config?.tspi);
    return res.status(201).json(await upload(req.user, req.body, req.file, limits, actionDeps));
  } catch (error) {
    const { status, body } = tspiActionError(error);
    logger.warn(`[TSPI ${label}] ${status} ${body.error}`);
    return res.status(status).json(body);
  }
};

/** M08: a document for the patient open in this chat (the TSPI upload button). */
router.post(
  '/documents',
  requireJwtAuth,
  configMiddleware,
  checkMCPUse,
  oneFile,
  uploadRoute('upload', uploadTspiDocument),
);

/** M15: the user's own knowledge uploads and their stage (the side panel's list). */
router.get('/knowledge', requireJwtAuth, configMiddleware, checkMCPUse, async (req, res) => {
  try {
    const items = await listTspiKnowledge(req.user, tspiUploadLimits(req.config?.tspi), actionDeps);
    return res.status(200).json({ items });
  } catch (error) {
    const { status, body } = tspiActionError(error);
    logger.warn(`[TSPI knowledge list] ${status} ${body.error}`);
    return res.status(status).json(body);
  }
});

/**
 * M15: a knowledge document, from tspi_upload_knowledge (in a chat) or the side panel (no chat
 * needed); it waits for a knowledge reviewer.
 */
router.post(
  '/knowledge',
  requireJwtAuth,
  configMiddleware,
  checkMCPUse,
  oneFile,
  uploadRoute('knowledge upload', uploadTspiKnowledge),
);

/**
 * Web search domains page: the sites the TSPI web evidence search may return. The Brain decides
 * who may see and change them (doctors, knowledge reviewers, platform admins); logic in
 * packages/api/src/tspi/domains.ts.
 */
const webDomainsRoute = (label, run) => async (req, res) => {
  try {
    return res.status(label === 'add' ? 201 : 200).json(await run(req));
  } catch (error) {
    const { status, body } = tspiActionError(error);
    logger.warn(`[TSPI web domains ${label}] ${status} ${body.error}`);
    return res.status(status).json(body);
  }
};

router.use('/web-domains', requireJwtAuth, configMiddleware, checkMCPUse);
router.get(
  '/web-domains',
  webDomainsRoute('list', (req) => listTspiWebDomains(req.user, actionDeps)),
);
router.post(
  '/web-domains',
  webDomainsRoute('add', (req) => addTspiWebDomain(req.user, req.body ?? {}, actionDeps)),
);
router.patch(
  '/web-domains/:domain',
  webDomainsRoute('update', (req) =>
    updateTspiWebDomain(req.user, { ...(req.body ?? {}), domain: req.params.domain }, actionDeps),
  ),
);

/** TSPI admin Users page (chat ADMIN only): accounts, TSPI roles and Brain access. */
const ACCOUNT_FIELDS =
  '_id name username email avatar provider role openidId tspiRole tspiClinicId emailVerified twoFactorEnabled suspendedAt createdAt tenantId';
const UNSETTABLE = ['tspiRole', 'tspiClinicId', 'suspendedAt'];
const toAccount = (user) => (user ? { ...user, id: user._id.toString() } : null);

const usersHandlers = createTspiUsersHandlers({
  listAccounts: async () =>
    (await db.findUsers({}, ACCOUNT_FIELDS, { sort: { createdAt: -1 }, limit: 5000 })).map(
      toAccount,
    ),
  getAccount: async (id) => toAccount(await db.getUserById(id, ACCOUNT_FIELDS)),
  updateAccount: async (id, change) => {
    const set = {};
    const unset = [];
    for (const [key, value] of Object.entries(change)) {
      if (value === null && UNSETTABLE.includes(key)) {
        unset.push(key);
      } else {
        set[key] = value;
      }
    }
    await db.setUserFields(id, set, unset);
  },
  countActiveAdmins: () =>
    db.countUsers({ role: SystemRoles.ADMIN, suspendedAt: { $exists: false } }),
  endSessions: (id) => db.deleteAllUserSessions({ userId: id }),
  deleteAccount: async (id) => {
    const user = await db.getUserById(id, '-password -__v -totpSecret -backupCodes');
    if (!user) {
      return;
    }
    user.id = user._id.toString();
    const config = await getAppConfig({
      role: user.role,
      userId: user.id,
      tenantId: user.tenantId,
    });
    await deleteUserAccount({ user, config, body: {} });
  },
  brain: brainProvisioningConfigFromEnv(),
});

router.use('/users', requireJwtAuth, checkAdmin);
router.get('/users', usersHandlers.list);
router.patch('/users/:id', usersHandlers.update);
router.post('/users/:id/activate', usersHandlers.activate);
router.post('/users/:id/deactivate', usersHandlers.deactivate);
router.delete('/users/:id', usersHandlers.remove);

module.exports = router;
