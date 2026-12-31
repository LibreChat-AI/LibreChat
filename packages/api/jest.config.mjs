import { fileURLToPath } from 'node:url';
import { maxWorkers, workerIdleMemoryLimit } from '../../config/jest.workers.cjs';

const swcTransformer = fileURLToPath(new URL('../../config/jest.swc.cjs', import.meta.url));

const esModules = [
  // Its nested `jose` ships ES modules only, so both names are needed.
  '@a2a-js/sdk',
  'jose',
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
  'css-what',
  'domelementtype',
  'domhandler',
  'dom-serializer',
  'domutils',
  'entities',
  'htmlparser2',
  'parse5',
  'sanitize-html',
  'uuid',
  // The Markdown parser, and what it is made of.
  'mdast-util-[^/]+',
  'micromark[^/]*',
  'unist-util-[^/]+',
  'character-(?:entities|reference)[^/]*',
  'is-(?:alphanumerical|alphabetical|decimal|hexadecimal)',
  'decode-named-character-reference',
  'escape-string-regexp',
  'longest-streak',
  'markdown-table',
  'ccount',
  'devlop',
  'zwitch',
].join('|');

export default {
  roots: ['<rootDir>/src'],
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
    '\\.[cm]?[jt]sx?$': swcTransformer,
  },
  transformIgnorePatterns: [`/node_modules/(?!.*/node_modules/)(?!(${esModules})/).*/`],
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
    '<rootDir>/../../config/jest.setup.loopback.cjs',
  ],
  maxWorkers,
  workerIdleMemoryLimit,
  restoreMocks: true,
  testTimeout: 15000,
};
