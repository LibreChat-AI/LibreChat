const express = require('express');
const mongoose = require('mongoose');
const {
  createWatches,
  createEventLogs,
  createEventStops,
  createConnections,
  createTriggerRuns,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  createCancel,
  createProviders,
  createTokenStore,
  GenerationJobManager,
  createIngressHandler,
  createProxyAwareFetch,
} = require('@librechat/api');
const { listAgentEventItemDeliveries } = require('~/models');
const stop = require('~/server/services/Agents/stop');
const { enqueueAgentTrigger, joinAgentTriggerBatch } = require('~/server/services/Agents/triggers');
const { getAppConfig } = require('~/server/services/Config/app');

const { events: integrations } = require('~/server/services/Integrations');

const router = express.Router();
const subscriptions = createSubscriptions(mongoose);
const connections = createConnections(mongoose);
const watches = createWatches(mongoose);
const stops = createEventStops(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: signed deliveries from the
// deployment's event provider apps, and from webhook sources at their own addresses. No user
// session; the signature is the authentication.
const receive = createIngressHandler({
  getAppConfig,
  env: process.env,
  connections,
  stops,
  match: subscriptions.match,
  watches: {
    following: watches.following,
    subscription: subscriptions.get,
    claim: watches.claim,
    publish: watches.publish,
    release: watches.release,
  },
  enqueue: enqueueAgentTrigger,
  join: joinAgentTriggerBatch,
  log: createEventLogs(mongoose),
  providers: createProviders({
    fetch: createProxyAwareFetch(),
    secrets: connections.secrets,
    credentials: connections,
    tokens: createTokenStore({
      connections,
      subscriptions,
      watches,
      integration: integrations.forConnection,
      env: process.env,
    }),
  }),
  // A person asking an item to stop ends its running turn, as the owner's Stop in the chat does.
  cancel: createCancel({
    runs: createTriggerRuns(mongoose),
    receipts: stops,
    subjects: subscriptions.stopSubjects,
    queued: listAgentEventItemDeliveries,
    jobs: GenerationJobManager,
    getAppConfig,
    stop,
  }),
});

router.post('/:provider', receive);
router.post('/:provider/:address', receive);

module.exports = router;
