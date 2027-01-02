const express = require('express');
const {
  limiterCache,
  removePorts,
  generateCheckAccess,
  createArtifactReportLimiter,
  createArtifactMarkupLimiter,
  createArtifactRecordLimiter,
  createLinkLimiters,
  createLiveLimiter,
  createSlotLimiter,
} = require('@librechat/api');
const { PermissionTypes, Permissions } = require('librechat-data-provider');
const { createFileLimiters } = require('~/server/middleware/limiters/uploadLimiters');
const {
  artifactHandlers: handlers,
  linkHandlers,
  liveHandlers,
  slotHandlers,
} = require('~/server/services/Exhibits');
const { requireJwtAuth, strictConfigMiddleware } = require('~/server/middleware');
const { getRoleByName } = require('~/models');

const router = express.Router();

const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();
const limitWrites = [fileUploadIpLimiter, fileUploadUserLimiter];
const limitReports = createArtifactReportLimiter({ limiterCache, removePorts });
const limitMarkup = createArtifactMarkupLimiter({ limiterCache, removePorts });
const limitRecords = createArtifactRecordLimiter({ limiterCache, removePorts });
const { changes: limitLinks } = createLinkLimiters({ limiterCache, removePorts });
const limitLive = createLiveLimiter({ limiterCache, removePorts });
const limitSlots = createSlotLimiter({ limiterCache, removePorts });
const checkUse = generateCheckAccess({
  permissionType: PermissionTypes.ARTIFACTS,
  permissions: [Permissions.USE],
  getRoleByName,
});
const checkCreate = generateCheckAccess({
  permissionType: PermissionTypes.ARTIFACTS,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName,
});

router.use(requireJwtAuth);
/** A failed lookup must not bring back the base config: an override may switch this off. */
router.use(strictConfigMiddleware);
/** Before the checks below, so that people can take back consent when they may use nothing any more. */
router.delete('/:id/consent', liveHandlers.withdraw);
router.use(handlers.requireEnabled);
router.use(checkUse);

router.get('/', handlers.list);
router.post('/', checkCreate, limitWrites, handlers.create);
router.post('/embeds', limitSlots, slotHandlers.forPerson);
router.get('/:id', handlers.get);
router.patch('/:id', limitWrites, handlers.update);
router.delete('/:id', handlers.remove);
router.post('/:id/copy', checkCreate, limitWrites, handlers.copy);
router.get('/:id/link', linkHandlers.get);
router.put('/:id/link', limitLinks, linkHandlers.save);
router.delete('/:id/link', linkHandlers.withdraw);
router.get('/:id/notes', handlers.listNotes);
router.put('/:id/note-names', limitWrites, handlers.nameNotes);
router.delete('/:id/notes/:noteId', handlers.removeNote);
router.get('/:id/archive', handlers.exposure);
router.post('/:id/archive', handlers.archive);
router.delete('/:id/archive', handlers.unarchive);
router.get('/:id/versions', handlers.listVersions);
router.post('/:id/versions', limitWrites, handlers.publish);
router.get('/:id/versions/:number', handlers.getVersion);
router.get('/:id/versions/:number/view', handlers.view);
router.get('/:id/versions/:number/embeds', linkHandlers.hidden);
router.post('/:id/versions/:number/report', limitReports, handlers.report);
router.post('/:id/versions/:number/markup', limitMarkup, handlers.markup);
router.get('/:id/versions/:number/records', handlers.listRecords);
router.post('/:id/versions/:number/records', limitRecords, handlers.changeRecord);
router.post('/:id/versions/:number/notes', limitMarkup, handlers.keepNotes);
router.post('/:id/versions/:number/calls', limitLive, liveHandlers.run);
router.get('/:id/versions/:number/consent', limitLive, liveHandlers.ask);
router.post('/:id/versions/:number/consent', limitLive, liveHandlers.answer);
router.patch('/:id/versions/:number', limitWrites, handlers.label);
router.get('/:id/versions/:number/files/*path', handlers.getFile);

module.exports = router;
