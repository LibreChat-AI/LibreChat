const { isEnabled, checkStoredAccountBan } = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');

function accountIsBanned(userId) {
  const enabled = isEnabled(process.env.BAN_VIOLATIONS);
  if (!enabled) return Promise.resolve(false);
  const store = require('~/cache').getLogStores(ViolationTypes.BAN);
  return checkStoredAccountBan(userId.toString(), store, enabled);
}

module.exports = accountIsBanned;
