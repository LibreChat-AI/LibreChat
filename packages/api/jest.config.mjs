import { maxWorkers, workerIdleMemoryLimit } from '../../config/jest.workers.cjs';

const esModules = [
  'mongodb',
  '@librechat/agents',
  '@librechat/code',
  '@langchain/langgraph',
  '@langchain/langgraph-checkpoint',
  '@langchain/langgraph-sdk',
  '@mistralai/mistralai',
  '@modelcontextprotocol/ext-apps',
  // The real OTLP HTTP transport lazily imports node:http and node:https.
  '@opentelemetry/otlp-exporter-base',
  'domelementtype',
  'domhandler',
  'dom-serializer',
  'domutils',
  'entities',
  'htmlparser2',
  'sanitize-html',
  'uuid',
].join('|');

export default {
  collectCoverageFrom: ['src/**/*.{js,jsx,ts,tsx}', '!<rootDir>/node_modules/'],
  coveragePathIgnorePatterns: ['/node_modules/', '/dist/'],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/dist/',
    '\\.dev\\.ts$',
    '\\.helper\\.ts$',
    '\\.helper\\.d\\.ts$',
    '/__tests__/helpers/',
    '\\.manual\\.spec\\.[jt]sx?$',
  ],
  coverageReporters: ['text', 'cobertura'],
  testResultsProcessor: 'jest-junit',
  transform: {
    '\\.[cm]?[jt]sx?$': [
      'babel-jest',
      {
        plugins: [
          '@babel/plugin-transform-modules-commonjs',
          '@babel/plugin-transform-dynamic-import',
        ],
        presets: [
          ['@babel/preset-env', { targets: { node: 'current' } }],
          '@babel/preset-typescript',
        ],
      },
    ],
  },
  transformIgnorePatterns: [`/node_modules/(?!(${esModules})/).*/`],
  moduleNameMapper: {
    '^@src/(.*)$': '<rootDir>/src/$1',
    '^~/api/(.*)$': '<rootDir>/../../api/$1',
    '~/(.*)': '<rootDir>/src/$1',
  },
  // coverageThreshold: {
  //   global: {
  //     statements: 58,
  //     branches: 49,
  //     functions: 50,
  //     lines: 57,
  //   },
  // },
  testEnvironment: '<rootDir>/../../config/jest.environment.cjs',
  setupFiles: [
    '<rootDir>/jest.setup.cjs',
    '<rootDir>/../../config/jest.setup.logging.cjs',
    '<rootDir>/../../config/jest.setup.mongo.cjs',
  ],
  maxWorkers,
  workerIdleMemoryLimit,
  restoreMocks: true,
  testTimeout: 15000,
};
