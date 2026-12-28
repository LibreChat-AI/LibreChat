const express = require('express');
const {
  assertModelBoundContent,
  createShareContentPreflight,
  withConversationHistory,
  createShareUnderLease,
  updateShareUnderLease,
  createFileResponder,
  createSharedFileResolver,
  reportLocatorTraversalFailure,
  isEnabled,
  isContentFilterError,
  isConversationImportError,
  generateCheckAccess,
  grantCreationPermissions,
  ensureLinkPermissions,
  isFileSnapshotEnabled,
  isFileSnapshotKillSwitchActive,
  buildSharedLinkStartupPayload,
  deleteSharedLinkWithCleanup,
  updateSharedLinkPermissionsExpiration,
  isActiveExpirationDate,
  getSharedLinkExpiration,
  parseSharedLinksPageSize,
  isValidSharedLinksCursor,
  MAX_SHARED_LINK_SEARCH_LENGTH,
  createSharedLinkConfigMiddleware,
  createLabeledImageHandler,
  createLabeledImageReadFile,
  resolveDownloadPath,
  createSharedLangfuseSessionResolver,
  recordShareLinkRejection,
  traceIdForMessage,
  prepareResultToolCallPreviews,
  createBaseConfigMiddleware,
  createSlotLimiter,
  createCheckLimiter,
  limiterCache,
  removePorts,
} = require('@librechat/api');
const {
  logger,
  runAsSystem,
  tenantStorage,
  createChatExpirationDate,
} = require('@librechat/data-schemas');
const { PermissionTypes, Permissions } = require('librechat-data-provider');
const db = require('~/models');
const {
  getFiles,
  updateFile,
  getSharedMessages,
  createSharedLink,
  updateSharedLink,
  getSharedLinks,
  getSharedLink,
  findOwnedSharedLink,
  findShareConversationRetention,
  getSharedLinkFile,
  backfillSharedLinkFiles,
  getMessages,
  getRoleByName,
} = db;
const {
  slotHandlers,
  checkHandlers,
  chatArtifacts,
  chatArtifactHandlers,
} = require('~/server/services/Exhibits');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { cleanFileName, getContentDisposition } = require('~/server/utils/files');
const canAccessSharedLink = require('~/server/middleware/canAccessSharedLink');
const { forkSharedConversation } = require('~/server/utils/import/fork');
const { createForkLimiters, createShareLimiters } = require('~/server/middleware/limiters');
const optionalShareFileAuth = require('~/server/middleware/optionalShareFileAuth');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
const { getHeldCapabilities } = require('~/server/middleware/roles/capabilities');
const configMiddleware = require('~/server/middleware/config/app');
const { getAppConfig } = require('~/server/services/Config/app');
const router = express.Router();
const sharedLinkConfigMiddleware = createSharedLinkConfigMiddleware({ getAppConfig });
const sharedStartupConfigMiddleware = createSharedLinkConfigMiddleware({
  getAppConfig,
  failClosed: true,
});

const getSharedLangfuseSessionUrl = createSharedLangfuseSessionResolver({
  getHeldCapabilities,
  getMessages,
});

const SHARE_SERVICE_ERROR_STATUS = {
  INVALID_PARAMS: 400,
  TARGET_MESSAGE_NOT_FOUND: 400,
  NO_MESSAGES: 400,
  CONVERSATION_NOT_FOUND: 404,
  SHARE_NOT_FOUND: 404,
  SHARE_EXISTS: 409,
  RESOURCE_PERMISSIONS_BUSY: 409,
  SHARE_REVISION_MISMATCH: 409,
};

const OBSERVABLE_SHARE_REJECTIONS = new Set(['TARGET_MESSAGE_NOT_FOUND', 'NO_MESSAGES']);

const sendShareServiceError = (req, res, error, fallbackMessage, operation) => {
  const status = SHARE_SERVICE_ERROR_STATUS[error?.code] ?? 500;
  const message = status === 500 ? fallbackMessage : error.message;
  const code = status === 500 ? undefined : error.code;

  if (OBSERVABLE_SHARE_REJECTIONS.has(code)) {
    const targetMessageId = req.body?.targetMessageId;
    const requestId = tenantStorage.getStore()?.requestId ?? req.requestId;
    const traceId =
      typeof targetMessageId === 'string' ? traceIdForMessage(targetMessageId) : undefined;

    recordShareLinkRejection(operation, code);
    logger.warn('[share] Shared link publication rejected', {
      event: 'share_link_rejected',
      operation,
      code,
      ...(requestId && { request_id: requestId }),
      ...(traceId && { trace_id: traceId }),
    });
  }

  return res.status(status).json({ message, ...(code && { code }) });
};

const checkSharedLinksAccess = generateCheckAccess({
  permissionType: PermissionTypes.SHARED_LINKS,
  permissions: [Permissions.CREATE],
  getRoleByName,
});

const resolveSharedLinkExpiration = (req, conversationId) =>
  getSharedLinkExpiration(
    { req, conversationId },
    {
      getConvo: findShareConversationRetention,
      createExpirationDate: createChatExpirationDate,
      logger,
    },
  );

/**
 * Shared messages
 */
const allowSharedLinks =
  process.env.ALLOW_SHARED_LINKS === undefined || isEnabled(process.env.ALLOW_SHARED_LINKS);

/** Run within the snapshot file's tenant context (mirrors canAccessSharedLink). */
const runWithTenant = (tenantId, fn) =>
  tenantId ? tenantStorage.run({ tenantId }, fn) : runAsSystem(fn);

/** Mirrors the owner preview route: pending records older than this are swept to
 * 'failed' on the next poll so the client poller terminates. */
const PREVIEW_LAZY_SWEEP_CUTOFF_MS = 2 * 60 * 1000;

const enforceSharedFileContentPolicy = (req, res, next) => {
  try {
    assertModelBoundContent({
      onTraversalFailure: reportLocatorTraversalFailure,
      filters: req.config?.filters,
      files: [req.liveFile],
    });
    return next();
  } catch (error) {
    if (isContentFilterError(error)) {
      return res.status(error.statusCode).json(error.body);
    }
    return next(error);
  }
};

const resolveShareFile = createSharedFileResolver({
  isFileSnapshotKillSwitchActive,
  getSharedLinkFile,
  backfillSharedLinkFiles,
  getFiles,
});

const serveFile = createFileResponder({
  cleanFileName,
  getStrategyFunctions,
  getContentDisposition,
});

/**
 * An update keeps the shareId, so these URLs are stable across re-publishes: without the
 * revalidation `serveFile` asks for, a viewer's cached copy would outlive a revoked "share files"
 * choice or a replaced snapshot.
 */
const streamSharedFile = (req, res, disposition) =>
  serveFile(req, res, req.shareFile, {
    disposition,
    text: req.liveFile?.text,
    direct: req.query.direct === 'true',
  });

if (allowSharedLinks) {
  const { forkIpLimiter, forkUserLimiter } = createForkLimiters();
  const { shareIpLimiter, shareUserLimiter } = createShareLimiters();
  const limitSlots = createSlotLimiter({ limiterCache, removePorts });
  const limitChecks = createCheckLimiter({ limiterCache, removePorts });

  router.get(
    '/:shareId/config',
    optionalJwtAuth,
    canAccessSharedLink,
    sharedStartupConfigMiddleware,
    (req, res) => {
      try {
        const payload = buildSharedLinkStartupPayload(req.config);
        res.set('Cache-Control', 'private, no-store');
        res.status(200).json(payload);
      } catch (error) {
        logger.error('Error getting shared startup config:', error);
        res.status(500).json({ message: 'Error getting shared startup config' });
      }
    },
  );

  router.get(
    '/:shareId',
    optionalJwtAuth,
    shareIpLimiter,
    shareUserLimiter,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    async (req, res) => {
      try {
        const contentPreflight = createShareContentPreflight(req.config?.filters, {
          onTraversalFailure: reportLocatorTraversalFailure,
          sharedFileMetadata: true,
          legacyPii: req.config?.messageFilter?.pii,
        });
        const sharePromise = getSharedMessages(req.params.shareId, req.shareResourceId, {
          // Viewer-independent: the per-link choice (stored on the share) decides
          // file inclusion; only a global env kill switch can force it off here.
          snapshotFiles: !isFileSnapshotKillSwitchActive(),
          preflight: contentPreflight,
          showArtifacts: () =>
            chatArtifacts.mayShow(
              { id: req.shareOwnerId, tenantId: req.shareTenantId },
              { isSignedIn: req.user != null },
            ),
        });
        const langfuseSessionPromise = getSharedLangfuseSessionUrl({
          viewer: req.user,
          shareTenantId: req.shareTenantId,
          shareConversationId: req.shareConversationId,
          shareOwnerId: req.shareOwnerId,
          config: req.config?.langfuse,
        }).catch((error) => {
          logger.warn('[share] Failed to resolve Langfuse session link:', error);
          return null;
        });
        const [share, langfuseSessionUrl] = await Promise.all([
          sharePromise,
          langfuseSessionPromise,
        ]);
        if (share) {
          res.set('Cache-Control', 'private, no-store');
          res
            .status(200)
            .json(langfuseSessionUrl == null ? share : { ...share, langfuseSessionUrl });
        } else {
          res.status(404).end();
        }
      } catch (error) {
        if (isContentFilterError(error)) {
          return res.status(error.statusCode).json(error.body);
        }
        logger.error('Error getting shared messages:', error);
        res.status(500).json({ message: 'Error getting shared messages' });
      }
    },
  );

  router.get(
    '/:shareId/artifacts/:artifactId/versions/:version',
    optionalJwtAuth,
    shareIpLimiter,
    shareUserLimiter,
    createBaseConfigMiddleware(() => getAppConfig({ baseOnly: true }), logger),
    chatArtifactHandlers.view,
  );

  router.post(
    '/:shareId/artifacts/embeds',
    optionalJwtAuth,
    createBaseConfigMiddleware(() => getAppConfig({ baseOnly: true }), logger),
    limitSlots,
    slotHandlers.forReader,
  );

  router.post(
    '/:shareId/artifacts/:artifactId/versions/:version/check',
    optionalJwtAuth,
    createBaseConfigMiddleware(() => getAppConfig({ baseOnly: true }), logger),
    limitChecks,
    checkHandlers.forReader,
  );

  router.post(
    '/:shareId/fork',
    requireJwtAuth,
    forkIpLimiter,
    forkUserLimiter,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    async (req, res) => {
      try {
        const previewToolCalls = prepareResultToolCallPreviews(req, { getAppConfig });
        const result = await forkSharedConversation({
          shareId: req.params.shareId,
          shareResourceId: req.shareResourceId,
          requestUserId: req.user.id,
          userRole: req.user.role,
          idOnTheSource: req.user.idOnTheSource,
          userTenantId: req.user.tenantId,
          targetMessageIndex: req.body?.targetMessageIndex,
          shareRevision: req.body?.shareRevision,
          // Viewer-independent: honor the global shared-file kill switch, matching
          // the GET share route so disabled file snapshots aren't copied into forks.
          snapshotFiles: !isFileSnapshotKillSwitchActive(),
          sharedContentPreflight: createShareContentPreflight(req.config?.filters, {
            onTraversalFailure: reportLocatorTraversalFailure,
            sharedFileMetadata: true,
            legacyPii: req.config?.messageFilter?.pii,
          }),
        });
        if (!result) {
          return res.status(404).json({ message: 'Shared conversation not found' });
        }
        return res.status(201).json(await previewToolCalls(result));
      } catch (error) {
        if (isContentFilterError(error)) {
          return res.status(error.statusCode).json(error.body);
        }
        if (isConversationImportError(error)) {
          return res.status(error.statusCode).json(error.body);
        }
        if (error?.code !== 'SHARE_REVISION_MISMATCH') {
          logger.error('Error forking shared conversation:', error);
        }
        return sendShareServiceError(req, res, error, 'Error forking shared conversation', 'fork');
      }
    },
  );

  /**
   * Preview status for a snapshotted file. Read live from the file record so the
   * status is always current (deferred previews may resolve after the share was
   * created) and large extracted text is never embedded in the share document.
   */
  router.get(
    '/:shareId/files/:file_id/preview',
    optionalJwtAuth,
    optionalShareFileAuth,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    resolveShareFile,
    enforceSharedFileContentPolicy,
    async (req, res) => {
      try {
        const { file_id } = req.params;
        let liveFile = req.liveFile;
        // Lazy-sweep orphaned pending records to 'failed' so the client preview
        // poller reaches a terminal state (mirrors the owner preview route).
        if (liveFile?.status === 'pending' && liveFile.updatedAt instanceof Date) {
          const ageMs = Date.now() - liveFile.updatedAt.getTime();
          if (ageMs > PREVIEW_LAZY_SWEEP_CUTOFF_MS) {
            const swept = await updateFile(
              { file_id, status: 'failed', previewError: 'orphaned' },
              { status: 'pending', updatedAt: liveFile.updatedAt },
            );
            if (swept) {
              liveFile = swept;
            }
          }
        }
        const status = liveFile?.status || 'ready';
        const payload = { file_id, status };
        if (status === 'ready' && liveFile?.text != null) {
          payload.text = liveFile.text;
          payload.textFormat = liveFile.textFormat ?? null;
        } else if (status === 'failed' && liveFile?.previewError) {
          payload.previewError = liveFile.previewError;
        }
        res.set('Cache-Control', 'private, no-store');
        return res.status(200).json(payload);
      } catch (error) {
        logger.error('[shareFileAccess] Error fetching shared preview:', error);
        return res.status(500).json({ message: 'Error fetching preview' });
      }
    },
  );

  /** Download a snapshotted file (attachment disposition). */
  router.get(
    '/:shareId/files/:file_id/download',
    optionalJwtAuth,
    optionalShareFileAuth,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    resolveShareFile,
    enforceSharedFileContentPolicy,
    async (req, res) => {
      try {
        await runWithTenant(req.shareFile.tenantId, () => streamSharedFile(req, res, 'attachment'));
      } catch (error) {
        logger.error('[shareFileAccess] Error downloading shared file:', error);
        if (!res.headersSent) {
          return res.status(500).send('Error downloading file');
        }
        res.destroy();
      }
    },
  );

  const labeledImageHandler = createLabeledImageHandler({
    readFile: createLabeledImageReadFile({ getStrategyFunctions, resolveDownloadPath }),
    getContentDisposition,
  });

  router.get(
    '/:shareId/files/:file_id/labeled',
    optionalJwtAuth,
    optionalShareFileAuth,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    resolveShareFile,
    enforceSharedFileContentPolicy,
    async (req, res) => {
      try {
        req.fileAccess = { file: req.shareFile };
        await runWithTenant(req.shareFile.tenantId, () => labeledImageHandler(req, res));
      } catch (error) {
        logger.error('[shareFileAccess] Error serving labeled shared file:', error);
        if (!res.headersSent) {
          return res.status(500).json({ message: 'Error serving labeled file' });
        }
      }
    },
  );

  /** Inline-serve a snapshotted file (image src, generic view). */
  router.get(
    '/:shareId/files/:file_id',
    optionalJwtAuth,
    optionalShareFileAuth,
    canAccessSharedLink,
    sharedLinkConfigMiddleware,
    resolveShareFile,
    enforceSharedFileContentPolicy,
    async (req, res) => {
      try {
        await runWithTenant(req.shareFile.tenantId, () => streamSharedFile(req, res, 'inline'));
      } catch (error) {
        logger.error('[shareFileAccess] Error serving shared file:', error);
        if (!res.headersSent) {
          return res.status(500).send('Error serving file');
        }
        res.destroy();
      }
    },
  );
}

/**
 * Shared links
 */
router.get('/', requireJwtAuth, async (req, res) => {
  try {
    const sortBy =
      typeof req.query.sortBy === 'string' && ['createdAt', 'title'].includes(req.query.sortBy)
        ? req.query.sortBy
        : 'createdAt';
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : undefined;

    if (search && search.length > MAX_SHARED_LINK_SEARCH_LENGTH) {
      return res.status(400).json({
        message: `search must be ${MAX_SHARED_LINK_SEARCH_LENGTH} characters or fewer`,
      });
    }

    if (cursor && !isValidSharedLinksCursor(cursor, sortBy)) {
      return res.status(400).json({ message: 'cursor is not valid for this sort' });
    }

    const params = {
      pageParam: cursor,
      pageSize: parseSharedLinksPageSize(req.query.pageSize),
      sortBy,
      sortDirection: ['asc', 'desc'].includes(req.query.sortDirection)
        ? req.query.sortDirection
        : 'desc',
      search: search || undefined,
    };

    const result = await getSharedLinks(
      req.user.id,
      params.pageParam,
      params.pageSize,
      params.sortBy,
      params.sortDirection,
      params.search,
    );

    res.status(200).send({
      links: result.links,
      nextCursor: result.nextCursor,
      hasNextPage: result.hasNextPage,
    });
  } catch (error) {
    logger.error('Error getting shared links:', error);
    res.status(500).json({ message: 'Error getting shared links' });
  }
});

router.get('/link/:conversationId', requireJwtAuth, async (req, res) => {
  try {
    const share = await getSharedLink(req.user.id, req.params.conversationId);

    if (share._id && share.success) {
      await ensureLinkPermissions(share._id, req.user.id);
    }

    return res.status(200).json({
      _id: share._id,
      success: share.success,
      shareId: share.shareId,
      targetMessageId: share.targetMessageId,
      snapshotFiles: share.snapshotFiles,
      includeArtifacts: share.includeArtifacts,
      conversationId: req.params.conversationId,
    });
  } catch (error) {
    logger.error('Error getting shared link:', error);
    res.status(500).json({ message: 'Error getting shared link' });
  }
});

router.get(
  '/link/:conversationId/artifacts',
  requireJwtAuth,
  checkSharedLinksAccess,
  chatArtifactHandlers.offer,
);

router.post(
  '/:conversationId',
  requireJwtAuth,
  configMiddleware,
  checkSharedLinksAccess,
  async (req, res) => {
    try {
      const { targetMessageId, snapshotFiles: requestedSnapshotFiles } = req.body ?? {};
      if (
        targetMessageId !== undefined &&
        (typeof targetMessageId !== 'string' || targetMessageId.trim().length === 0)
      ) {
        return res.status(400).json({ message: 'targetMessageId must be a non-empty string' });
      }
      if (requestedSnapshotFiles !== undefined && typeof requestedSnapshotFiles !== 'boolean') {
        return res.status(400).json({ message: 'snapshotFiles must be a boolean' });
      }

      const expiredAt = await resolveSharedLinkExpiration(req, req.params.conversationId);
      if (expiredAt != null && !isActiveExpirationDate(expiredAt)) {
        return res.status(404).end();
      }

      const role = await getRoleByName(req.user.role);
      const sharedLinksPerms = role?.permissions?.[PermissionTypes.SHARED_LINKS] || {};
      const grantPublic = sharedLinksPerms[Permissions.SHARE_PUBLIC] === true;
      // Per-link opt-out: snapshot only when the feature is enabled AND the user
      // did not uncheck "share files" (body flag absent defaults to enabled).
      const snapshotFiles = isFileSnapshotEnabled(req.config) && requestedSnapshotFiles !== false;
      const contentPreflight = createShareContentPreflight(req.config?.filters, {
        onTraversalFailure: reportLocatorTraversalFailure,
        snapshotFiles,
        user: req.user,
        getFiles,
        sharedFileMetadata: true,
        sharedFileMetadataFiles: false,
        legacyPii: req.config?.messageFilter?.pii,
      });

      const created = await withConversationHistory(
        db,
        req.user,
        req.params.conversationId,
        createShareUnderLease(
          () =>
            createSharedLink(
              req.user.id,
              req.params.conversationId,
              targetMessageId,
              expiredAt,
              snapshotFiles,
              contentPreflight,
              chatArtifactHandlers.chosen(req),
            ),
          (link, fence) =>
            grantCreationPermissions(link._id, req.user.id, grantPublic, expiredAt, fence),
        ),
      );
      if (created) {
        res.status(200).json(created);
      } else {
        res.status(404).end();
      }
    } catch (error) {
      if (isContentFilterError(error)) {
        return res.status(error.statusCode).json(error.body);
      }
      if (!OBSERVABLE_SHARE_REJECTIONS.has(error?.code)) {
        logger.error('Error creating shared link:', error);
      }
      return sendShareServiceError(req, res, error, 'Error creating shared link', 'create');
    }
  },
);

/** Updating or re-scoping a link re-publishes conversation content, so it is gated
 * on the same CREATE permission as POST; revoking CREATE must stop updates too.
 * DELETE stays ungated so an owner can always retract a link they no longer may create. */
router.patch(
  '/:shareId',
  requireJwtAuth,
  configMiddleware,
  checkSharedLinksAccess,
  async (req, res) => {
    try {
      const { targetMessageId, snapshotFiles: requestedSnapshotFiles } = req.body ?? {};
      if (
        targetMessageId !== undefined &&
        (typeof targetMessageId !== 'string' || targetMessageId.trim().length === 0)
      ) {
        return res.status(400).json({ message: 'targetMessageId must be a non-empty string' });
      }
      if (requestedSnapshotFiles !== undefined && typeof requestedSnapshotFiles !== 'boolean') {
        return res.status(400).json({ message: 'snapshotFiles must be a boolean' });
      }

      let expiredAt;
      const existing = await findOwnedSharedLink(req.user.id, req.params.shareId);
      if (existing?.conversationId) {
        expiredAt = await resolveSharedLinkExpiration(req, existing.conversationId);
      }
      if (expiredAt != null && !isActiveExpirationDate(expiredAt)) {
        return res.status(404).end();
      }

      const snapshotFiles = isFileSnapshotEnabled(req.config) && requestedSnapshotFiles !== false;
      const contentPreflight = createShareContentPreflight(req.config?.filters, {
        onTraversalFailure: reportLocatorTraversalFailure,
        snapshotFiles,
        user: req.user,
        getFiles,
        sharedFileMetadata: true,
        sharedFileMetadataFiles: false,
        legacyPii: req.config?.messageFilter?.pii,
      });
      const beforePublish =
        existing?._id && expiredAt !== undefined
          ? () => updateSharedLinkPermissionsExpiration(existing._id, expiredAt)
          : undefined;
      const updatedShare = await withConversationHistory(
        db,
        req.user,
        existing?.conversationId,
        updateShareUnderLease(
          (publish) =>
            updateSharedLink(
              req.user.id,
              req.params.shareId,
              targetMessageId,
              expiredAt,
              snapshotFiles,
              contentPreflight,
              publish,
              chatArtifactHandlers.chosen(req, existing?._id),
            ),
          beforePublish,
        ),
      );
      if (!updatedShare) {
        return res.status(404).end();
      }

      return res.status(200).json(updatedShare);
    } catch (error) {
      if (isContentFilterError(error)) {
        return res.status(error.statusCode).json(error.body);
      }
      if (!OBSERVABLE_SHARE_REJECTIONS.has(error?.code)) {
        logger.error('Error updating shared link:', error);
      }
      return sendShareServiceError(req, res, error, 'Error updating shared link', 'update');
    }
  },
);

router.delete('/:shareId', requireJwtAuth, async (req, res) => {
  try {
    const result = await deleteSharedLinkWithCleanup(req.user.id, req.params.shareId);

    if (!result) {
      return res.status(404).json({ message: 'Share not found' });
    }

    return res.status(200).json(result);
  } catch (error) {
    logger.error('Error deleting shared link:', error);
    return res.status(500).json({ message: 'Error deleting shared link' });
  }
});

module.exports = router;
