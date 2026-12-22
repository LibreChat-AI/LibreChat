import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import tsParser from '@typescript-eslint/parser';
import { Linter } from 'eslint';
import { appUrlRestrictions } from '../../eslint.config.mjs';

const linter = new Linter();
const config = [
  {
    files: ['**/*.tsx'],
    languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'no-restricted-syntax': ['error', ...appUrlRestrictions] },
  },
];
const lint = (code) => linter.verify(code, config, 'sample.tsx');

const allowed = [
  `const a = <img src="assets/x.png" />;`,
  `const a = <a href="//cdn.example.com/x" />;`,
  `const a = <a href="https://example.com/x" />;`,
  `const a = <img src={resolveAppUrl('/images/x.png')} />;`,
  `const a = <img src={resolveAppUrl(file.filepath)} />;`,
  `const mask = 'url(assets/icon.svg)';`,
  `const mask = 'url(//cdn.example.com/icon.svg)';`,
  'const mask = `url(${resolveAppUrl("/assets/icon.svg")})`;',
  'const a = <img src={`${base}/images/x.png`} />;',
  `const a = <img alt="/x" data-src="/x" />;`,
  `const a = <img src={user.name} />;`,
  `fetch(resolveAppUrl('/api/x'));`,
  `fetch('https://example.com/x');`,
  `fetch(url);`,
  `const u = new URL(path, window.location.origin);`,
  `const u = new URL(resolveAppUrl('/api/x'), window.location.origin).href;`,
  `const n = window.location.origin;`,
  `const u = window.location.origin + resolveAppUrl('/c/new');`,
  'const u = `${window.location.origin}${resolveAppUrl(`/api/x/${id}`)}?a=1`;',
];

const rejected = [
  `const a = <img src="/images/x.png" />;`,
  `const a = <a href="/c/new" />;`,
  `const a = <a href={'/c/new'} />;`,
  `const a = <video poster="/images/x.png" />;`,
  `const a = <img srcSet="/images/x.png 2x" />;`,
  `const mask = 'url(/assets/icon.svg) center';`,
  'const mask = `url("/assets/${icon}.svg")`;',
  'const a = <img src={`/images/${id}.png`} />;',
  `fetch('/api/x');`,
  'fetch(`/api/${id}`);',
  `window.fetch('/api/x');`,
  `const u = window.location.origin + '/api';`,
  `const u = location.origin + path;`,
  'const u = `${window.location.origin}/api`;',
  'const u = `${location.origin}/api`;',
  `const a = <img src={file.filepath} />;`,
  `const a = <img src={file?.filepath} />;`,
  `const a = <img src={user.avatar} />;`,
  `const a = <img src={ep.iconURL} />;`,
  `const a = <img src={file.preview} />;`,
  `const a = <a href={file.filepath} />;`,
];

describe('app URL restrictions', () => {
  for (const code of allowed) {
    it(`allows ${code}`, () => assert.deepEqual(lint(code), []));
  }
  for (const code of rejected) {
    it(`flags ${code}`, () => {
      const messages = lint(code);
      assert.equal(messages.length, 1, JSON.stringify(messages));
      assert.match(messages[0].message, /resolveAppUrl|router Link/);
    });
  }
});
