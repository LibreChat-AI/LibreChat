require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const path = require('path');
const mongoose = require('mongoose');
const {
  backfillInsightsAttribution,
  createInsightsIndexes,
  findMissingInsightsIndexes,
} = require('@librechat/data-schemas');

require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const connect = require('./connect');
require('~/db/models');

/**
 * Stores the root agent on messages and usage saved before Insights recorded it, after fixing
 * the root agent of legacy agent conversations. Idempotent; safe to run while the server is up.
 *
 * Usage: npm run migrate:insights [-- --dry-run] [-- --batch-size=1000]
 */
(async () => {
  let exitCode = 0;
  try {
    const dryRun = process.argv.includes('--dry-run') || process.env.npm_config_dry_run === 'true';
    const batchArg = process.argv.find((arg) => arg.startsWith('--batch-size='));
    const unknown = process.argv.slice(2).filter((arg) => arg !== '--dry-run' && arg !== batchArg);
    if (unknown.length > 0) {
      throw new Error(`Unknown option: ${unknown.join(' ')}`);
    }
    const batchSize = batchArg ? Number(batchArg.split('=')[1]) : 1000;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new Error('--batch-size must be a positive integer');
    }
    await connect();
    if (!dryRun) {
      await createInsightsIndexes(mongoose);
    }
    const results = {};
    for (const collection of ['conversations', 'messages', 'transactions']) {
      const totals = { processed: 0, updated: 0 };
      let after;
      do {
        const result = await backfillInsightsAttribution(mongoose, {
          collection,
          batchSize,
          after,
          apply: !dryRun,
        });
        totals.processed += result.processed;
        totals.updated += result.updated;
        after = result.nextAfter;
      } while (after);
      results[collection] = totals;
    }
    const missingIndexes = await findMissingInsightsIndexes(mongoose);
    console.log(JSON.stringify({ dryRun, missingIndexes, ...results }, null, 2));
  } catch (error) {
    console.error('Insights migration failed:', error);
    exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
  /** Exit explicitly: with Redis enabled, the cache clients opened on connect keep the process alive. */
  process.exit(exitCode);
})();
