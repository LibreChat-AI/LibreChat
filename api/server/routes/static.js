const express = require('express');
const {
  isEnabled,
  initializeS3,
  createS3ImageHandler,
  createAzureImageHandler,
  getAzureContainerClient,
  setUploadedImageSecurityHeaders,
} = require('@librechat/api');
const staticCache = require('../utils/staticCache');
const paths = require('~/config/paths');

const skipGzipScan = !isEnabled(process.env.ENABLE_IMAGE_OUTPUT_GZIP_SCAN);

const router = express.Router();
router.use(
  staticCache(paths.imageOutput, {
    skipGzipScan,
    setResponseHeaders: setUploadedImageSecurityHeaders,
  }),
);
router.use(createAzureImageHandler({ getContainer: getAzureContainerClient }));
router.use(createS3ImageHandler({ env: process.env, getClient: initializeS3 }));

module.exports = router;
