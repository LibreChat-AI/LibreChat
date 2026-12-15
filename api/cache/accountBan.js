const { isEnabled, checkStoredAccountBan } = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');

module.exports = (userId) =>
  checkStoredAccountBan(
    userId,
    () => require('~/cache').getLogStores(ViolationTypes.BAN),
    isEnabled(process.env.BAN_VIOLATIONS),
  );
