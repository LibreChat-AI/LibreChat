const express = require('express');
const { setOAuthSession } = require('@librechat/api');
const { checkBan, requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { identityHandlers: handlers, linkHandlers: links } = require('~/server/services/Channels');
const { reads, writes, page } = require('~/server/services/DiscordLimits');

const router = express.Router();
// Service handlers apply the channel service guard, which establishes the exact tenant/channel.
router.get('/service/:channelId/identity/:externalUserId', handlers.inspectActor);
router.post('/service/:channelId/identity/:externalUserId/ticket', handlers.issue);
router.post('/service/:channelId/identity/:externalUserId/confirm', handlers.confirm);
router.post('/service/:channelId/identity/:externalUserId/reply', handlers.reply);
router.post('/links/preview', requireJwtAuth, checkBan, requireSameOrigin, reads, handlers.preview);
router.post(
  '/links/accept',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  writes,
  setOAuthSession,
  handlers.accept,
);
router.get('/links', requireJwtAuth, reads, handlers.list);
router.get('/links/summary', requireJwtAuth, reads, links.summary);
router.get('/links/:provider', requireJwtAuth, page, links.page);
router.delete('/links/:provider/:linkId', requireJwtAuth, requireSameOrigin, writes, links.revoke);
// Provider names fall through to the legacy single-link route for every other segment.
router.delete(
  '/links/:provider',
  links.known,
  requireJwtAuth,
  requireSameOrigin,
  writes,
  links.revokeAll,
);
router.delete('/links/:linkId', requireJwtAuth, requireSameOrigin, writes, handlers.revoke);

module.exports = router;
