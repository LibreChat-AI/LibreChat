const { createSlackProfileReader, decryptCredential } = require('@librechat/api');
const db = require('~/models');

/** One reader for the whole process, so its cache is shared. */
module.exports = createSlackProfileReader({ channels: db, decrypt: decryptCredential });
