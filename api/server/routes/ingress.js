const express = require('express');
const mongoose = require('mongoose');
const {
  createWatches,
  createEventLogs,
  createConnections,
  createTriggerRuns,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  createCancel,
  createProviders,
  createTokenStore,
  GenerationJobManager,
  deleteAgentCheckpoint,
  createIngressHandler,
  createProxyAwareFetch,
  captureAgentCheckpointGeneration,
} = require('@librechat/api');
const {
  getMessages,
  saveMessage,
  saveConvo,
  getPersistedPrivateTextId,
  getPrivateMessageTexts,
  listAgentEventItemDeliveries,
} = require('~/models');
const {
  recordScheduleOutcome,
  beginScheduledStop,
  acknowledgeScheduledStopPersistence,
} = require('~/server/services/Schedules');
const { enqueueAgentTrigger, joinAgentTriggerBatch } = require('~/server/services/Agents/triggers');
const { getAppConfig } = require('~/server/services/Config/app');

const router = express.Router();
const subscriptions = createSubscriptions(mongoose);
const connections = createConnections(mongoose);
const watches = createWatches(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: signed deliveries from the
// deployment's event provider apps, and from webhook sources at their own addresses. No user
// session; the signature is the authentication.
const receive = createIngressHandler({
  getAppConfig,
  env: process.env,
  connections,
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
    tokens: createTokenStore({ connections, subscriptions, watches, env: process.env }),
  }),
  // A person asking an item to stop ends its running turn, as the owner's Stop in the chat does.
  cancel: createCancel({
    runs: createTriggerRuns(mongoose),
    queued: listAgentEventItemDeliveries,
    jobs: GenerationJobManager,
    getAppConfig,
    stop: {
      messages: { getMessages, saveMessage, getPersistedPrivateTextId, getPrivateMessageTexts },
      saveConvo,
      checkpoints: { capture: captureAgentCheckpointGeneration, remove: deleteAgentCheckpoint },
      schedules: { beginScheduledStop, acknowledgeScheduledStopPersistence, recordScheduleOutcome },
    },
  }),
});

router.post('/:provider', receive);
router.post('/:provider/:address', receive);

module.exports = router;
