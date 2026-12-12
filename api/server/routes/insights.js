const express = require('express');
const {
  createInsightsAccessHandler,
  createInsightsAccessResolver,
  createInsightsConversationsHandler,
  createInsightsHandler,
  isEnabled,
} = require('@librechat/api');
const { requireJwtAuth, strictConfigMiddleware } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();
const resolveAccess = createInsightsAccessResolver({
  isInsightsEnabled: () => isEnabled(process.env.ENABLE_INSIGHTS),
  getAgents: db.getAgents,
  getUserPrincipals: db.getUserPrincipals,
  hasCapabilityForPrincipals: db.hasCapabilityForPrincipals,
  findAccessibleResources: db.findAccessibleResources,
});

router.use(requireJwtAuth, strictConfigMiddleware);
router.get('/access', createInsightsAccessHandler({ resolveAccess }));
router.get('/', createInsightsHandler({ resolveAccess, getInsights: db.getInsights }));
router.get(
  '/conversations',
  createInsightsConversationsHandler({
    resolveAccess,
    getInsightsConversations: db.getInsightsConversations,
  }),
);

module.exports = router;
