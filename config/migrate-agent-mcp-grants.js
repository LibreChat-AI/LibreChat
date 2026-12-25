require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateAgentMCPGrants, formatAgentMCPGrantReport } = require('@librechat/data-schemas');
const { exitWhenFlushed } = require('./helpers');

const getNumber = (flag) => {
  const arg = process.argv.find((value) => value.startsWith(`${flag}=`));
  return arg ? Number(arg.slice(flag.length + 1)) : undefined;
};

(async () => {
  try {
    const dryRun = process.argv.includes('--dry-run');
    const connect = require('./connect');
    await connect();
    const result = await migrateAgentMCPGrants(mongoose.connection, {
      dryRun,
      batchSize: getNumber('--batch-size'),
      maxIds: getNumber('--max-ids'),
    });
    console.log(formatAgentMCPGrantReport(result, { dryRun }));
  } catch (error) {
    console.error('Agent MCP grant migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await exitWhenFlushed();
  }
})();
