require('dotenv').config();
const mongoose = require('mongoose');
const { backfillAgentFavoriteCounts } = require('@librechat/data-schemas');
const connect = require('./connect');

/**
 * Stores each agent's favourite count (the users who favourited it) on the agent, for the
 * popular marketplace sort to page through. Also repairs counts that drifted. Idempotent;
 * safe to run while the server is up, and worth running again once a rolling deploy completes.
 *
 * Usage: npm run migrate:agent-favorite-counts [-- --dry-run] [-- --batch-size=500]
 */
(async () => {
  let exitCode = 0;
  try {
    await connect();
    const batchArg = process.argv.find((arg) => arg.startsWith('--batch-size='));
    const result = await backfillAgentFavoriteCounts(mongoose.connection, {
      dryRun: process.argv.includes('--dry-run'),
      batchSize: batchArg ? parseInt(batchArg.split('=')[1], 10) || undefined : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('Agent favourite count migration failed:', error);
    exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
  /** Exit explicitly: with Redis enabled, the cache clients opened on connect keep the process alive. */
  process.exit(exitCode);
})();
