const {
  createAgentPictures,
  getFirebaseStorage,
  getAgentS3AvatarKey,
  getCloudFrontConfig,
  createStoredFileChecker,
  getAzureContainerClient,
} = require('@librechat/api');
const { getStrategyFunctions } = require('./strategies');

/** The configured storage that agent pictures live in. */
module.exports = createAgentPictures({
  s3: {
    AWS_REGION: process.env.AWS_REGION,
    AWS_BUCKET_NAME: process.env.AWS_BUCKET_NAME,
    AWS_ENDPOINT_URL: process.env.AWS_ENDPOINT_URL,
  },
  getS3AvatarKey: getAgentS3AvatarKey,
  getFirebaseStorage,
  getCloudFrontConfig,
  getAzureContainerClient,
  hasStoredFile: createStoredFileChecker(),
  getDeleter: (source) => getStrategyFunctions(source).deleteFile,
});
