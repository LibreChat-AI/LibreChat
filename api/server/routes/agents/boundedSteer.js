const {
  createMessageFilterPii,
  reportLocatorTraversalFailure,
  rejectBatchedAssistantSteer,
} = require('@librechat/api');
const { moderateText, requireTermsAcceptance } = require('~/server/middleware');
const { getFiles } = require('~/models');
const bounded = require('~/server/services/Endpoints/agents/boundedSteer');

module.exports = (router, config, limiters) => {
  router.get('/chat/steer/bounded', config, requireTermsAcceptance, bounded.review);
  router.post(
    '/chat/steer/bounded',
    config,
    requireTermsAcceptance,
    rejectBatchedAssistantSteer,
    ...limiters,
    createMessageFilterPii({
      onTraversalFailure: reportLocatorTraversalFailure,
      getConfig: (req) => req.config?.messageFilter?.pii,
      getFilters: (req) => req.config?.filters,
      getFiles,
    }),
    moderateText,
    bounded.submit,
  );
};
