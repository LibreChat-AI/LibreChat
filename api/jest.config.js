const { maxWorkers, workerIdleMemoryLimit } = require('../config/jest.workers.cjs');
const markdown = require('../config/jest.markdown.cjs');
const swcTransformer = require.resolve('../config/jest.swc.cjs');

const esModules = [
  '@a2a-js/sdk',
  'mongodb',
  '@librechat/agents',
  '@librechat/code',
  'openid-client',
  'oauth4webapi',
  'jose',
  '@langchain/langgraph',
  '@langchain/langgraph-checkpoint',
  '@langchain/langgraph-sdk',
  '@mistralai/mistralai',
  '@modelcontextprotocol/ext-apps',
  'uuid',
  'sse\\.js',
  'sanitize-html',
  'css-what',
  'parse5',
  'htmlparser2',
  'domhandler',
  'domelementtype',
  'domutils',
  'dom-serializer',
  'entities',
  ...markdown,
].join('|');

module.exports = {
  testEnvironment: require.resolve('../config/jest.environment.cjs'),
  clearMocks: true,
  roots: ['<rootDir>'],
  coverageDirectory: 'coverage',
  maxWorkers,
  workerIdleMemoryLimit,
  testTimeout: 30000, // 30 seconds timeout for all tests
  setupFiles: [
    './test/jestSetup.js',
    './test/__mocks__/logger.js',
    require.resolve('../config/jest.setup.mongo.cjs'),
    require.resolve('../config/jest.setup.loopback.cjs'),
  ],
  moduleNameMapper: {
    '~/(.*)': '<rootDir>/$1',
    '~/data/auth.json': '<rootDir>/__mocks__/auth.mock.json',
    '^openid-client/passport$': '<rootDir>/test/__mocks__/openid-client-passport.js',
    '^openid-client$': '<rootDir>/test/__mocks__/openid-client.js',
  },
  transform: {
    '\\.[cm]?[jt]sx?$': swcTransformer,
  },
  transformIgnorePatterns: [`/node_modules/(?!.*/node_modules/)(?!(${esModules})/).*/`],
};
