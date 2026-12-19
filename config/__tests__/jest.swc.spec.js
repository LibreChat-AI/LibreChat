'use strict';

const vm = require('node:vm');
const path = require('node:path');

const { createTransformer, parserForPath, makeExportsJestCompatible } = require('../jest.swc.cjs');

describe('config/jest.swc.cjs', () => {
  const baseOpts = {
    config: { cwd: process.cwd() },
    configString: '{}',
    instrument: false,
    supportsStaticESM: false,
  };

  test('selects parser per extension so .ts angle-bracket assertions and .js JSX both parse', () => {
    expect(parserForPath('foo.ts')).toEqual({ syntax: 'typescript', tsx: false, decorators: true });
    expect(parserForPath('foo.mts')).toEqual({
      syntax: 'typescript',
      tsx: false,
      decorators: true,
    });
    expect(parserForPath('foo.cts')).toEqual({
      syntax: 'typescript',
      tsx: false,
      decorators: true,
    });
    expect(parserForPath('foo.tsx')).toEqual({ syntax: 'typescript', tsx: true, decorators: true });
    expect(parserForPath('foo.js')).toEqual({ syntax: 'ecmascript', jsx: true });
    expect(parserForPath('foo.jsx')).toEqual({ syntax: 'ecmascript', jsx: true });
    expect(parserForPath('foo.mjs')).toEqual({ syntax: 'ecmascript', jsx: true });

    const transformer = createTransformer({ react: true });
    const tsResult = transformer.process('export const v = <string>("ok");', 'sample.ts', baseOpts);
    expect(tsResult.code).toContain('"ok"');

    const jsJsxResult = transformer.process(
      'export const C = () => <div />;',
      'sample.js',
      baseOpts,
    );
    expect(jsJsxResult.code).toContain('jsx');
  });

  test('replaces Vite import.meta expressions via AST while preserving strings, comments, and template text', () => {
    const src = [
      "const literal = 'import.meta.env.VITE_TEST';",
      '// import.meta.hot should stay in comment',
      '/* import.meta.url in block comment */',
      'const regexWithQuote = /[\'"]/;',
      'export const hot = import.meta.hot?.data;',
      'export const mode = import.meta.env.MODE;',
      'export const viteFlag = import.meta.env.VITE_FLAT_THREAD;',
      'export const tpl = `mode=${import.meta.env.MODE} raw=import.meta.env`;',
      'export const url = import.meta.url;',
    ].join('\n');

    const transformer = createTransformer({ react: true, importMeta: true });
    const { code } = transformer.process(src, 'sample.tsx', baseOpts);

    expect(code).toContain("const literal = 'import.meta.env.VITE_TEST';");
    expect(code).toContain('/* import.meta.url in block comment */');
    expect(code).toContain('undefined?.data');
    expect(code).toContain("process.env.NODE_ENV || 'test'");
    expect(code).toContain('VITE_FLAT_THREAD');
    expect(code).toContain("require('node:url').pathToFileURL(__filename).href");
    expect(code).toContain('raw=import.meta.env');
    expect(code).not.toContain('import.meta.hot?.data');
    expect(code).not.toContain('import.meta.env.MODE');
    expect(code).not.toContain('const url = import.meta.url');
  });

  test('getCacheKey changes on instrument flag, config options, and file extension', () => {
    const covOpts = { ...baseOpts, instrument: true };

    const tNode = createTransformer({ react: false, importMeta: false });
    const tReact = createTransformer({ react: true, importMeta: false });
    const tClient = createTransformer({ react: true, importMeta: true });

    const kBase = tNode.getCacheKey('export const x = 1;', 'a.ts', baseOpts);
    const kCov = tNode.getCacheKey('export const x = 1;', 'a.ts', covOpts);
    const kReact = tReact.getCacheKey('export const x = 1;', 'a.ts', baseOpts);
    const kClient = tClient.getCacheKey('export const x = 1;', 'a.ts', baseOpts);
    const kTsx = tNode.getCacheKey('export const x = 1;', 'a.tsx', baseOpts);

    expect(new Set([kBase, kCov, kReact, kClient, kTsx]).size).toBe(5);
  });

  test('Change Quality instruments source with the same statement map as the API alias pass', () => {
    const normal = createTransformer();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      LIBRECHAT_JEST_PRECISE_COVERAGE: '1',
    });
    try {
      const precise = createTransformer();
      const babel = require('babel-jest').createTransformer(
        require('../../scripts/quality/babel.cjs'),
      );
      const source = 'export function count(value: number) { return value ? 1 : 0; }';
      const filename = path.join(process.cwd(), 'sample.ts');
      const options = {
        ...baseOpts,
        config: { ...baseOpts.config, rootDir: process.cwd() },
        instrument: true,
      };
      const collect = (code) => {
        const context = { exports: {} };
        vm.runInNewContext(code, context);
        return context.__coverage__[filename];
      };
      const native = collect(precise.process(source, filename, options).code);
      const alias = collect(babel.process(source, filename, options).code);

      expect(precise.canInstrument).toBe(true);
      expect(native).toEqual(alias);
      expect(native.hash).toEqual(expect.any(String));
      expect(native.statementMap).toEqual({
        0: { start: { line: 1, column: 39 }, end: { line: 1, column: 60 } },
      });
      expect(precise.process(source, filename, baseOpts).code).toEqual(
        normal.process(source, filename, baseOpts).code,
      );
      expect(precise.getCacheKey(source, filename, options)).not.toBe(
        normal.getCacheKey(source, filename, options),
      );
    } finally {
      env.restore();
    }
  });

  test('transforms dynamic import() to CommonJS require and hoists jest.mock calls', () => {
    const transformer = createTransformer({ react: false });

    const dyn = transformer.process(
      "export async function load() { return import('./dep'); }",
      'dyn.ts',
      baseOpts,
    );
    expect(dyn.code).toMatch(/require\(["']\.\/dep["']\)/);

    const mockSrc = [
      "import { helper } from './helper';",
      "jest.mock('./helper', () => ({ helper: () => 42 }));",
      'export const result = helper();',
    ].join('\n');
    const hoisted = transformer.process(mockSrc, 'mock.test.ts', baseOpts);
    const mockIdx = hoisted.code.search(/jest\.mock\(['"]\.\/helper['"]/);
    const reqIdx = hoisted.code.search(/require\(['"]\.\/helper['"]\)/);
    expect(mockIdx).toBeGreaterThanOrEqual(0);
    expect(reqIdx).toBeGreaterThan(mockIdx);
  });

  test('emits configurable exports for jest.spyOn and TDZ-safe circular reads without shifting lines', () => {
    const transformer = createTransformer({ react: false });

    // Multi-export: spyOn + circular TDZ read + zero line delta
    const multiSrc = [
      'export const snapshotDuringInit = { ...exports };',
      'export const laterConst = 42;',
      'export function greet() { return "hi"; }',
    ].join('\n');
    const multiOut = transformer.process(multiSrc, 'multi.ts', baseOpts);
    const multiMod = { exports: {} };
    new Function('exports', 'module', multiOut.code)(multiMod.exports, multiMod);

    expect(multiMod.exports.snapshotDuringInit.laterConst).toBeUndefined();
    expect(multiMod.exports.laterConst).toBe(42);
    const spy = jest.spyOn(multiMod.exports, 'greet').mockReturnValue('mocked');
    expect(multiMod.exports.greet()).toBe('mocked');
    spy.mockRestore();
    expect(multiMod.exports.greet()).toBe('hi');

    // Single-export: spyOn + circular TDZ read
    const singleSrc = [
      'const before = exports.onlyVal;',
      'export const onlyVal = before === undefined ? "ok" : "bad";',
    ].join('\n');
    const singleOut = transformer.process(singleSrc, 'single.ts', baseOpts);
    const singleMod = { exports: {} };
    new Function('exports', 'module', singleOut.code)(singleMod.exports, singleMod);
    expect(singleMod.exports.onlyVal).toBe('ok');
    expect(Object.getOwnPropertyDescriptor(singleMod.exports, 'onlyVal').configurable).toBe(true);

    // Zero newline delta invariant
    const rawSample =
      '"use strict";\nObject.defineProperty(exports, "__esModule", {\n    value: true\n});\n' +
      'Object.defineProperty(exports, "x", {\n    enumerable: true,\n    get: function() {\n        return x;\n    }\n});\nconst x = 1;\n';
    expect(makeExportsJestCompatible(rawSample).split('\n').length).toBe(
      rawSample.split('\n').length,
    );
  });
});
