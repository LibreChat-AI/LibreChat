/**
 * Optional cleanup migration for legacy per-channel Slack identity links.
 * Existing per-channel links keep working without running this script.
 * Run during a quiet window when Slack traffic is drained; re-run if skippedActiveRuns > 0 or skippedPending > 0.
 */
require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateSlackWorkspaceIdentities } = require('@librechat/data-schemas');
const { exitWhenFlushed } = require('./helpers');

(async () => {
  try {
    const connect = require('./connect');
    await connect();
    console.log(
      await migrateSlackWorkspaceIdentities(mongoose.connection, {
        dryRun: process.argv.includes('--dry-run'),
      }),
    );
  } catch (error) {
    console.error('Slack workspace identity migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await exitWhenFlushed();
  }
})();
