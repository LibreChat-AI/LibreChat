const { maxWorkers } = require('../../config/jest.workers.cjs');
const swcTransformer = require.resolve('../../config/jest.swc.cjs');

module.exports = {
  transform: {
    '\\.[cm]?[jt]sx?$': swcTransformer,
  },
  collectCoverageFrom: ['src/**/*.{js,jsx,ts,tsx}', '!<rootDir>/node_modules/'],
  coveragePathIgnorePatterns: ['/node_modules/', '/dist/'],
  coverageReporters: ['text', 'cobertura'],
  testResultsProcessor: 'jest-junit',
  moduleNameMapper: {
    '^@src/(.*)$': '<rootDir>/src/$1',
  },
  // coverageThreshold: {
  //   global: {
  //     statements: 58,
  //     branches: 49,
  //     functions: 50,
  //     lines: 57,
  //   },
  // },
  maxWorkers,
  restoreMocks: true,
};
