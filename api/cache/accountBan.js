const { isEnabled, checkStoredAccountBan } = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');

function accountIsBanned(userId) {
  return checkStoredAccountBan(userId.toString(), {
    enabled: isEnabled(process.env.BAN_VIOLATIONS),
    getBan: (id) => {
      const store = require('~/cache').getLogStores(ViolationTypes.BAN);
      return store.opts.ttl > 0 ? store.get(id) : Promise.resolve(undefined);
    },
  });
}

module.exports = accountIsBanned;
