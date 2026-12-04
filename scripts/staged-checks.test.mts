import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';

test('mixed tree validates staged JSON and defers tree-wide checks', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'staged-checks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') };
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, { env, input, encoding: 'utf8' });
  git(['read-tree', 'HEAD']);
  for (const [manifest, expected] of [
    ['{broken', 1],
    ['{}', 0],
  ] as const) {
    const blob = git(['hash-object', '-w', '--stdin'], manifest).trim();
    git(['update-index', '--cacheinfo', `100644,${blob},package.json`]);
    const result = spawnSync(
      process.execPath,
      ['scripts/static-checks.mts', '--staged', '--only', 'json,suppressions'],
      { env, encoding: 'utf8' },
    );
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.match(result.stdout, /CI will run these checks/);
    assert.doesNotMatch(result.stdout, /All affected static checks passed/);
    if (expected) assert.match(result.stdout, /package.json:/);
  }
});
