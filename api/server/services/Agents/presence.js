const {
  createProcessPresence,
  isShutdownInProgress,
  getSafeErrorMetadata,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');

/** This process's proof of life, which the runs it executes point to. */
module.exports = createProcessPresence({
  isDraining: isShutdownInProgress,
  renewProcessPresence: db.renewProcessPresence,
  isProcessGone: db.isProcessGone,
  listGoneProcesses: db.listGoneProcesses,
  removeGoneProcess: db.removeGoneProcess,
  onError: (error) =>
    logger.error('[agents] Could not end the runs of a gone process', getSafeErrorMetadata(error)),
});
