require('dotenv').config();
const mongoose = require('mongoose');
const {
  isEnabled,
  createMongoConnector,
  buildMongoConnectionOptions,
  instrumentMongooseQueryMetrics,
} = require('@librechat/api');
const { buildAutoEncryptionOptions } = require('~/csfle/index');
const { runStartupMigration } = require('~/csfle/manager');

instrumentMongooseQueryMetrics(mongoose);

const uri = process.env.MONGO_URI;
const encrypted = isEnabled(process.env.CSFLE_ENABLED);
const connectMongo = createMongoConnector({
  mongoose: encrypted
    ? {
        connection: mongoose.connection,
        set: mongoose.set.bind(mongoose),
        async connect(mongoUri, options) {
          // Add KMS material after the shared connector logs its options.
          const autoEncryption = await buildAutoEncryptionOptions(mongoUri);
          return mongoose.connect(mongoUri, { ...options, autoEncryption });
        },
      }
    : mongoose,
  uri,
  cacheHost: global,
});

let migration;
async function connectDb() {
  const connection = await connectMongo();
  if (encrypted && isEnabled(process.env.CSFLE_AUTO_MIGRATE)) {
    migration ??= runStartupMigration(uri).catch((error) => {
      migration = undefined;
      throw error;
    });
    await migration;
  }
  return connection;
}

module.exports = {
  connectDb,
  buildMongoConnectionOptions,
};
