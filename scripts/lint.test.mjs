import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

test('a cached file still reports source and local rule changes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'lint-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = 'api/example.js';
  mkdirSync(join(cwd, 'api'));
  mkdirSync(join(cwd, 'scripts/eslint'), { recursive: true });
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  write(
    'eslint.config.mjs',
    `
    import rule from './scripts/eslint/rule.mjs';
    export default [{ plugins: { local: { rules: { check: rule } } },
      rules: { 'no-debugger': 'error', 'local/check': 'error' } }];
  `,
  );
  const plugin = 'scripts/eslint/rule.mjs';
  write(plugin, 'export default { create() { return {}; } };');
  function lint(...flags) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'lint.mjs'), ...flags, file],
      { cwd, encoding: 'utf8', env: { ...process.env, CI: '' } },
    );
    return { status, stdout, stderr };
  }

  write(file, 'export const value = 1;');
  assert.equal(lint().status, 0);
  write(file, 'debugger;');
  const error = lint();
  assert.equal(error.status, 1);
  assert.deepEqual(error, lint('--no-cache'));
  write(file, 'export const value = 1;');
  assert.equal(lint().status, 0);
  write(
    plugin,
    `export default { create(context) { return {
    Program(node) { context.report({ node, message: 'changed rule' }); }
  }; } };`,
  );
  assert.match(lint().stdout, /changed rule/);
});
