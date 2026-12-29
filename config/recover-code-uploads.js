require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { cleanMongoUri, recoverStuckCodeUploads } = require('@librechat/data-schemas');
const { runCodeUploadRecoveryCommand } = require('@librechat/api/cli');
const { exitWhenFlushed } = require('./helpers');

runCodeUploadRecoveryCommand(process.argv.slice(2), {
  connect: async () => {
    if (!process.env.MONGO_URI) {
      throw new Error('MONGO_URI is required');
    }
    // Maintenance owns one primary connection; do not import application bootstrapping or seeders.
    await mongoose.connect(cleanMongoUri(process.env.MONGO_URI), {
      autoIndex: false,
      autoCreate: false,
      readPreference: 'primary',
      maxPoolSize: 1,
      serverSelectionTimeoutMS: 10_000,
    });
  },
  disconnect: () => mongoose.disconnect(),
  recover: (options) => recoverStuckCodeUploads(mongoose.connection, options),
  write: console.log,
  writeError: console.error,
})
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    console.error('Code upload recovery failed');
    process.exitCode = 1;
  })
  .finally(exitWhenFlushed);
