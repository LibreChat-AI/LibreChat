require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateSlackWorkspaceAppIndex } = require('@librechat/data-schemas');
const { exitWhenFlushed } = require('./helpers');

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  if (!dryRun && !process.argv.includes('--writers-upgraded')) {
    console.error(
      'Refusing migration: first stop every server still running v0.8.9 or older, then pass --writers-upgraded. See UPGRADING.md.',
    );
    process.exitCode = 1;
    return;
  }
  try {
    const connect = require('./connect');
    await connect();
    const result = await migrateSlackWorkspaceAppIndex(mongoose.connection, { dryRun });
    console.log({ dryRun, ...result });
  } catch (error) {
    console.error('Slack workspace index migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await exitWhenFlushed();
  }
})();
