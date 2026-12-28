const { createOwnAccessContext } = require('@librechat/api');

// Loaded on first use, so that loading the agent routes does not load the channel services.
const storage = () => require('~/server/services/ChannelAuthority').storage;

/** Keeps a channel run that others can read away from what belongs to its person. */
module.exports = createOwnAccessContext({
  allowOwnAccess: (...run) => storage().allowOwnAccess(...run),
  findAudience: (run) => storage().findAudience(run),
  findAccessibleResources: (params) =>
    require('~/server/services/PermissionService').findAccessibleResources(params),
});
