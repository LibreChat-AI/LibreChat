const path = require('path');
const { availableParallelism } = require('node:os');
const apiConfig = require('../api/jest.config');

const apiDir = path.resolve(__dirname, '..', 'api');

const resolvedMapper = Object.fromEntries(
  Object.entries(apiConfig.moduleNameMapper).map(([key, value]) => [
    key,
    value.replace('<rootDir>', apiDir),
  ]),
);

module.exports = {
  ...apiConfig,
  // Several migration suites each start MongoDB and a separate CLI process.
  maxWorkers: availableParallelism() > 4 ? 2 : apiConfig.maxWorkers,
  roots: ['<rootDir>'],
  setupFiles: apiConfig.setupFiles.map((f) => path.resolve(apiDir, f)),
  moduleNameMapper: resolvedMapper,
};
