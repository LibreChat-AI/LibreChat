const {
  GenerationJobManager,
  createDeliveryRuns,
  createDeliveryRunReconciler,
} = require('@librechat/api');
const db = require('~/models');

// Thin wiring over the TypeScript implementation in packages/api: the runs that deliveries a
// key posted have started, as `GET /api/agents/v1/events/:id` reports them, and the loop that
// finishes the ones nobody reported. The server starts the loop and stops it on shutdown.
const runs = createDeliveryRuns({
  record: db.recordAgentTriggerRun,
  resume: db.resumeAgentTriggerRun,
  listOpen: db.listOpenAgentTriggerRuns,
  touch: db.touchAgentTriggerRun,
  jobs: GenerationJobManager,
  // Read when the sweep runs: the config service loads the app's models as it starts.
  getAppConfig: (options) => require('~/server/services/Config/app').getAppConfig(options),
});

module.exports = { runs, reconciler: createDeliveryRunReconciler(runs) };
