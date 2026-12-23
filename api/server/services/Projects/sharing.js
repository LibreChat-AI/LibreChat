const { createProjectSharing } = require('@librechat/api');
const db = require('~/models');

module.exports = createProjectSharing(db);
