const express = require('express');
const { setOAuthSession } = require('@librechat/api');
const { requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { identityHandlers: handlers, linkHandlers: links } = require('~/server/services/Channels');
const { reads, page } = require('~/server/services/DiscordLimits');

const router = express.Router();
// Service handlers apply the channel service guard, which establishes the exact tenant/channel.
router.get('/service/:channelId/identity/:externalUserId', handlers.inspectActor);
router.post('/service/:channelId/identity/:externalUserId/ticket', handlers.issue);
router.post('/service/:channelId/identity/:externalUserId/confirm', handlers.confirm);
router.post('/service/:channelId/identity/:externalUserId/reply', handlers.reply);
router.post('/links/preview', requireJwtAuth, requireSameOrigin, handlers.preview);
router.post('/links/accept', requireJwtAuth, requireSameOrigin, setOAuthSession, handlers.accept);
router.get('/links', requireJwtAuth, reads, handlers.list);
router.get('/links/summary', requireJwtAuth, links.summary);
router.get('/links/:provider', requireJwtAuth, page, links.page);
router.delete('/links/:provider/:linkId', requireJwtAuth, requireSameOrigin, links.revoke);
// Provider names fall through to the legacy single-link route for every other segment.
router.delete('/links/:provider', links.known, requireJwtAuth, requireSameOrigin, links.revokeAll);
router.delete('/links/:linkId', requireJwtAuth, requireSameOrigin, handlers.revoke);

module.exports = router;
