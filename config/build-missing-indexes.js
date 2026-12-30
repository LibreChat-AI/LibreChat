require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { createModels, buildMissingIndexes } = require('@librechat/data-schemas');
const { logIndexes } = require('@librechat/api/cli');
const { exitWhenFlushed } = require('./helpers');
const connect = require('./connect');

/** Builds the database indexes that are missing. Can run beside the servers, and again. */
(async () => {
  try {
    await connect();
    const { failed } = await buildMissingIndexes([
      ...Object.values(createModels(mongoose)),
      logIndexes(mongoose.connection.db),
    ]);
    process.exitCode = failed > 0 ? 1 : 0;
  } catch (error) {
    console.error('Building the missing indexes failed:', error?.codeName ?? error?.name);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await exitWhenFlushed();
  }
})();
