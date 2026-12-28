const { createRemoteTextRedaction } = require('@librechat/api');
const db = require('~/models');

module.exports = createRemoteTextRedaction({
  getFilters: (req) => req.config?.filters,
  getLegacyPii: (req) => req.config?.messageFilter?.pii,
  getKey: () => process.env.CREDS_KEY ?? '',
  store: db,
});
