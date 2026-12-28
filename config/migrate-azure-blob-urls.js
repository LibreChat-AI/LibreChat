require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { migrateAzureBlobURLs } = require('@librechat/data-schemas');
const { exitWhenFlushed } = require('./helpers');
const { BlobServiceClient } = require('@azure/storage-blob');

const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING;
let endpoint;
if (connectionString) {
  endpoint = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(
    process.env.AZURE_CONTAINER_NAME || 'files',
  ).url;
} else if (process.env.AZURE_STORAGE_ACCOUNT_NAME) {
  endpoint = `https://${process.env.AZURE_STORAGE_ACCOUNT_NAME}.blob.core.windows.net/${process.env.AZURE_CONTAINER_NAME || 'files'}`;
}

(async () => {
  try {
    const arg = process.argv.find((value) => value.startsWith('--batch-size='));
    const batchSize = arg ? Number(arg.slice('--batch-size='.length)) : undefined;
    const connect = require('./connect');
    await connect();
    console.log(
      await migrateAzureBlobURLs(mongoose.connection, {
        dryRun: process.argv.includes('--dry-run'),
        batchSize,
        endpoint,
      }),
    );
  } catch (error) {
    console.error('Azure blob URL migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    await exitWhenFlushed();
  }
})();
