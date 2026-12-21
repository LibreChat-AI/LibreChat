const { createCodeApiUploadRegistry } = require('@librechat/api');

/** Every Code API upload of this process counts against this one registry. */
const uploadRegistry = createCodeApiUploadRegistry();

module.exports = { uploadRegistry };
