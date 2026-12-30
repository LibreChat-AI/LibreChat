const { maxWorkers } = require('../../config/jest.workers.cjs');
const swcTransformer = require.resolve('../../config/jest.swc.cjs');

module.exports = {
  transform: {
    '\\.[cm]?[jt]sx?$': [swcTransformer, { react: true }],
  },
  collectCoverageFrom: ['src/**/*.{js,jsx,ts,tsx}', '!<rootDir>/node_modules/'],
  coveragePathIgnorePatterns: ['/node_modules/', '/dist/'],
  coverageReporters: ['text', 'cobertura'],
  maxWorkers,
  restoreMocks: true,
  // The workbench's own test drives a browser, under `npm run measure:test`.
  testPathIgnorePatterns: ['/node_modules/', '/packages/chat/workbench/'],
  // sse.js, react-dnd, some of @librechat/client's dependencies, the markdown pipeline (unified,
  // remark, rehype, micromark, mdast, hast), the code highlighter and the layout of a drawn flow ship
  // ES modules only, so jest transforms them like the package's own sources.
  transformIgnorePatterns: [
    '/node_modules/(?!.*/node_modules/)(?!(sse\\.js|refractor|css-what|parse5|entities|lowlight|highlight\\.js|fault|@react-dnd|react-dnd.*|dnd-core|@dicebear|lucide|lucide-react|morphicons|@ariakit/(react-components|react-utils|react-store|components|store|utils)|react-markdown|unified|bail|trough|remark-.*|rehype-.*|hast.*|vfile.*|micromark.*|mdast-.*|unist-.*|estree-util-.*|decode-named-character-reference|character-.*|devlop|ccount|longest-streak|dagre-d3-es|markdown-table|zwitch|escape-string-regexp|parse-entities|stringify-entities|trim-lines|style-to-object|inline-style-parser|html-url-attributes|comma-separated-tokens|space-separated-tokens|web-namespaces|property-information|is-.*)/)',
  ],
  // The component library's resolver: its ESM-only @ariakit packages need the `import` condition.
  resolver: '<rootDir>/../client/jest.resolver.cjs',
  // `test/` imports the package by its published entry names, as a consumer would; this points
  // those names at the sources so the suite needs no package build.
  moduleNameMapper: {
    '^@librechat/chat$': '<rootDir>/src/index.ts',
    '^@librechat/chat/(react|components|clickhouse)$': '<rootDir>/src/$1.ts',
    '^@librechat/chat/style\\.css$': '<rootDir>/src/style.css',
    // KaTeX's stylesheet, which the math loader imports for its effect. The style specs read the
    // packages' real stylesheets from disk.
    '^katex/dist/katex\\.min\\.css$': 'identity-obj-proxy',
    // What the ClickHouse card and Click UI's modules import beside them.
    '^\\.{1,2}/.+\\.css$': 'identity-obj-proxy',
    // Click UI takes a few functions from the ES module build, one file each.
    '^lodash-es$': 'lodash',
  },
  // The core runs without a DOM; a React spec opts into jsdom with a docblock.
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/jest.polyfills.js'],
  setupFilesAfterEnv: ['@testing-library/jest-dom/extend-expect'],
};
