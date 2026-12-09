const { startListingJobs } = require('@librechat/api');
const { distributedLock } = require('~/cache/distributedLock');
const db = require('~/models');

/** Starts the Marketplace v2 takedown sweep; a no-op while `marketplace.enabled` is off. */
const startMarketplaceJobs = (config) =>
  startListingJobs(config, { db, lock: distributedLock, steps: {} });

module.exports = { startMarketplaceJobs };
