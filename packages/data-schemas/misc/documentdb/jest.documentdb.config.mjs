/**
 * Jest config for Amazon DocumentDB live-compatibility tests.
 * These tests require network access to a real Amazon DocumentDB cluster
 * (VPC-only — run from a bastion/tunnel) and are NOT run in CI by default.
 *
 * Usage:
 *   DOCUMENTDB_URI="mongodb://user:pass@127.0.0.1:27017/librechat_compat?tls=true&retryWrites=false" \
 *   DOCUMENTDB_TLS_CA_FILE="global-bundle.pem" \
 *     npx jest --config misc/documentdb/jest.documentdb.config.mjs
 */
import base from '../../jest.config.mjs';

export default {
  rootDir: '../..',
  setupFiles: ['<rootDir>/misc/mongo.cjs'],
  testMatch: ['<rootDir>/misc/documentdb/**/*.documentdb.spec.ts'],
  moduleNameMapper: {
    '^@src/(.*)$': '<rootDir>/src/$1',
    '^~/(.*)$': '<rootDir>/src/$1',
  },
  transformIgnorePatterns: base.transformIgnorePatterns,
  transform: base.transform,
  restoreMocks: true,
  testTimeout: 120000,
};
