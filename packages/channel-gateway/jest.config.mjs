import { fileURLToPath } from 'node:url';

const swcTransformer = fileURLToPath(new URL('../../config/jest.swc.cjs', import.meta.url));

export default {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  transform: {
    '\\.[jt]s$': swcTransformer,
  },
  transformIgnorePatterns: [
    '/node_modules/(?!.*/node_modules/)(?!mdast-util-|micromark|decode-named-character-reference|devlop|longest-streak|unist-util-|zwitch|character-(?:entities|reference)|parse-entities|stringify-entities|is-(?:alphanumerical|alphabetical|decimal|hexadecimal)|ccount|markdown-table|escape-string-regexp)',
  ],
  testTimeout: 15000,
  restoreMocks: true,
};
