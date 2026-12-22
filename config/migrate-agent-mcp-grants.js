require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateAgentMCPGrants } = require('@librechat/data-schemas');

(async () => {
  try {
    const arg = process.argv.find((value) => value.startsWith('--batch-size='));
    const batchSize = arg ? Number(arg.slice('--batch-size='.length)) : undefined;
    const connect = require('./connect');
    await connect();
    console.log(
      await migrateAgentMCPGrants(mongoose.connection, {
        dryRun: process.argv.includes('--dry-run'),
        batchSize,
      }),
    );
  } catch (error) {
    console.error('Agent MCP grant migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
