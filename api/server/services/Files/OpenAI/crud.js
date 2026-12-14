const OpenAI = require('openai');
const { FileSources } = require('librechat-data-provider');
const {
  createArchiveFileHandlers,
  getProxyDispatcher,
  getAzureContainerClient,
  getCloudFrontConfig,
  initializeCloudFront,
  getFirebaseStorage,
  parseS3Key,
  getS3FileStream,
  deleteFileFromS3,
  getCloudFrontFileStream,
  deleteFileFromCloudFront,
} = require('@librechat/api');
const { deleteLocalFile, getLocalFileStream } = require('../Local/crud');
const { deleteFirebaseFile, getFirebaseFileStream } = require('../Firebase/crud');
const { deleteFileFromAzure, getAzureFileStream } = require('../Azure/crud');
const { getUserKeyValues } = require('~/models');

module.exports = createArchiveFileHandlers({
  get env() {
    return process.env;
  },
  getUserKeyValues,
  getAzureContainerClient,
  getCloudFrontConfig,
  initializeCloudFront,
  getFirebaseStorage,
  parseS3Key,
  adapters: {
    [FileSources.local]: { deleteFile: deleteLocalFile, getDownloadStream: getLocalFileStream },
    [FileSources.firebase]: {
      deleteFile: deleteFirebaseFile,
      getDownloadStream: getFirebaseFileStream,
    },
    [FileSources.azure_blob]: {
      deleteFile: deleteFileFromAzure,
      getDownloadStream: getAzureFileStream,
    },
    [FileSources.s3]: { deleteFile: deleteFileFromS3, getDownloadStream: getS3FileStream },
    [FileSources.cloudfront]: {
      deleteFile: deleteFileFromCloudFront,
      getDownloadStream: getCloudFrontFileStream,
    },
  },
  createClient(connection) {
    const dispatcher = getProxyDispatcher(process.env.PROXY);
    return new OpenAI({
      ...connection,
      organization: process.env.OPENAI_ORGANIZATION,
      ...(dispatcher && { fetchOptions: { dispatcher } }),
    });
  },
});
