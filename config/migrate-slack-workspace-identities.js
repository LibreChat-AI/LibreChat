require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateSlackWorkspaceIdentities } = require('@librechat/data-schemas');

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
  }
})();
