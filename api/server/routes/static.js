const express = require('express');
const { isEnabled, createAzureImageHandler, getAzureContainerClient } = require('@librechat/api');
const staticCache = require('../utils/staticCache');
const paths = require('~/config/paths');

const skipGzipScan = !isEnabled(process.env.ENABLE_IMAGE_OUTPUT_GZIP_SCAN);

const router = express.Router();
router.use(createAzureImageHandler({ env: process.env, getContainer: getAzureContainerClient }));
router.use(staticCache(paths.imageOutput, { skipGzipScan }));

module.exports = router;
