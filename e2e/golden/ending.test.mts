import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ending = pathToFileURL(path.join(import.meta.dirname, 'ending.mts')).href;

/** Runs a test file with this body as `run.mts` does. */
function run(body: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-ending-'));
  const file = path.join(folder, 'left.test.mjs');
  fs.writeFileSync(file, `import net from 'node:net';\nimport { test } from 'node:test';\n${body}`);
  /* Without it, so the inner runner does not take itself for a test file of this one. */
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  try {
    const { status, stdout } = spawnSync(process.execPath, ['--test', `--import=${ending}`, file], {
      env: { ...env, GOLDEN_END_MS: '300' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { status, stdout };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test('a file that leaves something open fails with its name', () => {
  const { status, stdout } = run("test('one', () => void net.createServer().listen(0));");
  assert.equal(status, 1);
  assert.match(stdout, /left\.test\.mjs did not end after its last test\. Still open: .*TCPServer/);
});

test('a file that ends by itself passes', () => {
  assert.equal(run("test('one', () => {});").status, 0);
});
