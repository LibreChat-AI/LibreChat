const {
  limiterCache,
  createDiscordManagementLimiters,
  createDiscordManagementSettingsReader,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');

module.exports = createDiscordManagementLimiters({
  readSettings: createDiscordManagementSettingsReader({ readAppConfig: getAppConfig }),
  store: (name) => limiterCache(`discord_management_${name}_limiter`),
});
