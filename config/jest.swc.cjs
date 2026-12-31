/**
 * Shared Jest SyncTransformer backed by @swc/core and @swc/jest.
 *
 * Replaces babel-jest across LibreChat workspaces while preserving:
 * - Per-extension parser selection (.ts/.mts/.cts without TSX so angle-bracket
 *   assertions parse cleanly, .tsx with TSX, .js/.jsx/.mjs/.cjs with JSX).
 * - Native SWC Jest hoisting (jest.mock / jest.unmock) and CJS dynamic import().
 * - AST-level Vite import.meta (.hot / .env / .url) replacement via SWC globals.
 * - Babel-compatible CJS export descriptors (configurable for jest.spyOn and
 *   TDZ-safe during circular jest.requireActual spreads, with zero line-number shift).
 * - Deterministic cache keys covering this transformer, SWC versions, options, and coverage.
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const swcCore = require('@swc/core');
const swcJest = require('@swc/jest');

const TRANSFORMER_SOURCE_HASH = crypto
  .createHash('sha256')
  .update(fs.readFileSync(__filename))
  .digest('hex')
  .slice(0, 16);

const SWC_VERSIONS = `${swcCore.version || 'unknown'}:${require('@swc/jest/package.json').version}`;

function resolveNodeTarget(nodeVersion = process.versions.node) {
  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  if (major >= 22) {
    return 'es2024';
  }
  if (major >= 18) {
    return 'es2023';
  }
  return 'es2022';
}

const NODE_TARGET = resolveNodeTarget();

const VITE_META_ENV_EXPR =
  '({' +
  '...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^VITE_/.test(k))),' +
  "NODE_ENV: process.env.NODE_ENV || 'test'," +
  "MODE: process.env.NODE_ENV || 'test'," +
  "BASE_URL: '/'," +
  "DEV: process.env.NODE_ENV !== 'production'," +
  "PROD: process.env.NODE_ENV === 'production'" +
  '})';

const IMPORT_META_VARS = Object.freeze({
  'import.meta.hot': 'undefined',
  'import.meta.env.MODE': "(process.env.NODE_ENV || 'test')",
  'import.meta.env.NODE_ENV': "(process.env.NODE_ENV || 'test')",
  'import.meta.env.BASE_URL': "'/'",
  'import.meta.env.DEV': "(process.env.NODE_ENV !== 'production')",
  'import.meta.env.PROD': "(process.env.NODE_ENV === 'production')",
  'import.meta.env': VITE_META_ENV_EXPR,
  'import.meta.url': "require('node:url').pathToFileURL(__filename).href",
});

const ESMODULE_HEADER = 'Object.defineProperty(exports, "__esModule", {\n    value: true\n});\n';

const SWC_MULTI_EXPORT_HELPER =
  'function _export(target, all) {\n' +
  '    for(var name in all)Object.defineProperty(target, name, {\n' +
  '        enumerable: true,\n' +
  '        get: Object.getOwnPropertyDescriptor(all, name).get\n' +
  '    });\n' +
  '}';

const JEST_MULTI_EXPORT_HELPER =
  'function _export(target, all) {\n' +
  '    for(var name in all)Object.defineProperty(target, name, {\n' +
  '        enumerable: true, configurable: true,\n' +
  '        get: (function(g){return function(){try{return g();}catch(e){if(e instanceof ReferenceError&&/before initialization/.test(e.message))return undefined;throw e;}};})(Object.getOwnPropertyDescriptor(all, name).get)\n' +
  '    });\n' +
  '}';

const SWC_EXPORT_STAR_HELPER =
  '            Object.defineProperty(to, k, {\n' +
  '                enumerable: true,\n' +
  '                get: function() {\n' +
  '                    return from[k];\n' +
  '                }\n' +
  '            });';

const JEST_EXPORT_STAR_HELPER =
  '            Object.defineProperty(to, k, {\n' +
  '                enumerable: true, configurable: true,\n' +
  '                get: function() {\n' +
  '                    return from[k];\n' +
  '                }\n' +
  '            });';

const SWC_SINGLE_EXPORT_RE =
  /^(Object\.defineProperty\(exports, "[^"]+", \{\n {4}enumerable: true,\n {4}get: function\(\) \{\n {8})(return [^;\n]+;)(\n {4}\}\n\}\);)/;

/**
 * Adjusts SWC's generated CommonJS export preamble so it matches babel-jest semantics:
 * 1. `configurable: true` lets `jest.spyOn(module, 'exportName')` redefine named exports.
 * 2. Guarding TDZ `ReferenceError` in export getters mirrors Babel's `exports.x = void 0`
 *    hoisting so circular `{ ...jest.requireActual(...) }` spreads do not throw mid-init.
 * Line count is strictly preserved so inline source maps and coverage lines stay exact.
 */
function makeExportsJestCompatible(code) {
  const headerIdx = code.indexOf(ESMODULE_HEADER);
  if (headerIdx === -1) {
    return code;
  }

  let out = code;
  if (out.includes(SWC_MULTI_EXPORT_HELPER)) {
    out = out.replace(SWC_MULTI_EXPORT_HELPER, () => JEST_MULTI_EXPORT_HELPER);
  }
  if (out.includes(SWC_EXPORT_STAR_HELPER)) {
    out = out.replace(SWC_EXPORT_STAR_HELPER, () => JEST_EXPORT_STAR_HELPER);
  }

  const afterHeaderIdx = headerIdx + ESMODULE_HEADER.length;
  const tail = out.slice(afterHeaderIdx);
  if (tail.startsWith('Object.defineProperty(exports, "')) {
    const patchedTail = tail.replace(
      SWC_SINGLE_EXPORT_RE,
      (_, prefix, retStmt, suffix) =>
        `${prefix.replace('enumerable: true,', 'enumerable: true, configurable: true,')}try{${retStmt}}catch(e){if(e instanceof ReferenceError&&/before initialization/.test(e.message))return undefined;throw e;}${suffix}`,
    );
    if (patchedTail !== tail) {
      out = out.slice(0, afterHeaderIdx) + patchedTail;
    }
  }

  return out;
}

function parserForPath(sourcePath) {
  const lower = sourcePath.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return { syntax: 'typescript', tsx: true, decorators: true };
  }
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return { syntax: 'typescript', tsx: false, decorators: true };
  }
  return { syntax: 'ecmascript', jsx: true };
}

function buildSwcOptions(sourcePath, transformerConfig) {
  const react = Boolean(transformerConfig && transformerConfig.react);
  const importMeta = Boolean(transformerConfig && transformerConfig.importMeta);

  return {
    swcrc: false,
    sourceMaps: 'inline',
    jsc: {
      parser: parserForPath(sourcePath),
      target: NODE_TARGET,
      keepClassNames: true,
      transform: {
        hidden: { jest: true },
        ...(react ? { react: { runtime: 'automatic' } } : {}),
        ...(importMeta ? { optimizer: { globals: { vars: IMPORT_META_VARS } } } : {}),
      },
    },
    module: {
      type: 'commonjs',
      ignoreDynamic: false,
    },
  };
}

function createTransformer(transformerConfig = {}) {
  const normalizedConfig = {
    react: Boolean(transformerConfig && transformerConfig.react),
    importMeta: Boolean(transformerConfig && transformerConfig.importMeta),
  };
  const configKey = JSON.stringify(normalizedConfig);
  const delegates = new Map();
  // Change Quality merges statement maps and needs Babel's original-source instrumentation.
  const precise = process.env.LIBRECHAT_JEST_PRECISE_COVERAGE === '1';
  let babel;
  const coverage = () =>
    (babel ??= require('babel-jest').createTransformer(require('../scripts/quality/babel.cjs')));

  const delegateFor = (sourcePath) => {
    const lower = sourcePath.toLowerCase();
    let bucket = 'js';
    if (lower.endsWith('.tsx')) {
      bucket = 'tsx';
    } else if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
      bucket = 'ts';
    }
    let transformer = delegates.get(bucket);
    if (!transformer) {
      transformer = swcJest.createTransformer(buildSwcOptions(sourcePath, normalizedConfig));
      delegates.set(bucket, transformer);
    }
    return transformer;
  };

  return {
    canInstrument: precise,
    getCacheKey(sourceText, sourcePath, options) {
      const delegate = precise && options.instrument ? coverage() : delegateFor(sourcePath);
      const baseKey = delegate.getCacheKey(sourceText, sourcePath, options);
      return crypto
        .createHash('sha256')
        .update(baseKey)
        .update('\0')
        .update(TRANSFORMER_SOURCE_HASH)
        .update('\0')
        .update(SWC_VERSIONS)
        .update('\0')
        .update(NODE_TARGET)
        .update('\0')
        .update(configKey)
        .update('\0')
        .update(options && options.instrument ? '1' : '0')
        .digest('hex');
    },
    process(sourceText, sourcePath, options) {
      if (precise && options.instrument) {
        return coverage().process(sourceText, sourcePath, options);
      }
      const result = delegateFor(sourcePath).process(sourceText, sourcePath, options);
      if (typeof result === 'string') {
        return makeExportsJestCompatible(result);
      }
      return {
        ...result,
        code: makeExportsJestCompatible(result.code),
      };
    },
  };
}

module.exports = {
  createTransformer,
  parserForPath,
  buildSwcOptions,
  makeExportsJestCompatible,
  resolveNodeTarget,
};
