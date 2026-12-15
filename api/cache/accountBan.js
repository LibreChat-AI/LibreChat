const { isEnabled, isActiveBan } = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');

async function accountIsBanned(userId) {
  if (!isEnabled(process.env.BAN_VIOLATIONS)) return false;
  const { getLogStores } = require('~/cache');
  const store = getLogStores(ViolationTypes.BAN);
  return store.opts.ttl > 0 && isActiveBan(await store.get(userId.toString()));
}

module.exports = accountIsBanned;
