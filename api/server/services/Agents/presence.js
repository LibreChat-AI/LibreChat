const {
  createProcessPresence,
  GenerationJobManager,
  isShutdownInProgress,
  getSafeErrorMetadata,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');

/** This process's proof of life, which the runs it executes point to. */
module.exports = createProcessPresence({
  publicationFloor: () => GenerationJobManager.publicationFloor(),
  isDraining: isShutdownInProgress,
  renewProcessPresence: db.renewProcessPresence,
  hasLiveProcess: db.hasLiveProcess,
  isProcessGone: db.isProcessGone,
  listGoneProcesses: db.listGoneProcesses,
  removeGoneProcess: db.removeGoneProcess,
  onError: (error) =>
    logger.error('[agents] Could not end the runs of a gone process', getSafeErrorMetadata(error)),
});
