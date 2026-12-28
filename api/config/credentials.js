require('dotenv').config({ path: process.env.LIBRECHAT_ENV_PATH || '.env' });

const { bootstrapCredentials } = require('@librechat/api/credentials');

module.exports = bootstrapCredentials();
