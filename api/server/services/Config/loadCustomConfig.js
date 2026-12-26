const path = require('path');
const {
  loadYaml,
  recordLoadedConfig,
  redactConfigSecretMaps,
  createCustomConfigLoader,
} = require('@librechat/api/cli');

const projectRoot = path.resolve(__dirname, '..', '..', '..', '..');
const defaultConfigPath = path.resolve(projectRoot, 'librechat.yaml');

module.exports = createCustomConfigLoader({
  loadLocal: loadYaml,
  defaultConfigPath,
  redactConfig: redactConfigSecretMaps,
  onLoad: recordLoadedConfig,
});
