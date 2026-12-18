const { createCodeApiUploadRegistry } = require('@librechat/api');

/** @type {ReturnType<typeof createCodeApiUploadRegistry> | undefined} */
let registry;

/** The one registry of this process: every Code API upload counts against the same limits. */
const getUploadRegistry = () => (registry ??= createCodeApiUploadRegistry());

module.exports = { getUploadRegistry };
