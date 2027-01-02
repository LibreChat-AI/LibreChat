const express = require('express');
const {
  createInsightsAccessHandler,
  createUsageHandler,
  createInsightsAccessResolver,
  createInsightsConversationsHandler,
  createInsightsHandler,
  isEnabled,
} = require('@librechat/api');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();
const isInsightsEnabled = () => isEnabled(process.env.ENABLE_INSIGHTS);
const resolveAccess = createInsightsAccessResolver({
  isInsightsEnabled,
  getAgents: db.getAgents,
  getRoleByName: db.getRoleByName,
  getAgentPermissionBits: db.getAgentPermissionBits,
  getUserPrincipals: db.getUserPrincipals,
  hasCapabilityForPrincipals: db.hasCapabilityForPrincipals,
  findAccessibleResources: db.findAccessibleResources,
});

router.use(requireJwtAuth, configMiddleware);
router.get(
  '/usage/:view',
  createUsageHandler({
    resolveAccess,
    isInsightsEnabled,
    resolveUsageItem: db.resolveUsageItem,
    getItemUsage: db.getItemUsage,
    getUsageSince: db.getUsageSince,
    getUsageComparison: db.getUsageComparison,
    getUsageSections: db.getUsageSections,
    getToolResults: db.getToolResults,
    getUsageCalls: db.getUsageCalls,
    getUsageAgentTools: db.getUsageAgentTools,
  }),
);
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
