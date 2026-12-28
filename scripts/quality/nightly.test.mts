import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';

import { boundary, range } from './nightly.mts';
import { changes, git } from './changes.mts';

/** A repository whose commits carry the given committer dates. */
function repository(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), 'quality-nightly-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(['init', '-q', '-b', 'dev'], directory);
  const run = (date: string, ...args: string[]) => {
    execFileSync(
      'git',
      ['-c', 'user.name=Quality Test', '-c', 'user.email=quality@example.invalid', ...args],
      { cwd: directory, env: { ...process.env, GIT_COMMITTER_DATE: date } },
    );
    return git(['rev-parse', 'HEAD'], directory).trim();
  };
  const commit = (date: string) =>
    run(date, 'commit', '--no-gpg-sign', '--allow-empty', '-qm', date);
  const merge = (date: string, branch: string) =>
    run(date, 'merge', '--no-gpg-sign', '--no-ff', '-qm', date, branch);
  return { directory, commit, merge };
}

test('the boundary is the latest 06:00 UTC that has passed, however late the run starts', () => {
  for (const [now, expected] of [
    ['2026-12-10T07:07:00Z', '2026-12-10T06:00:00.000Z'],
    ['2026-12-10T06:00:00Z', '2026-12-10T06:00:00.000Z'],
    ['2026-12-10T23:59:59Z', '2026-12-10T06:00:00.000Z'],
    ['2026-12-11T05:59:59Z', '2026-12-10T06:00:00.000Z'],
    ['2027-01-01T01:00:00Z', '2026-12-31T06:00:00.000Z'],
  ])
    assert.equal(boundary(new Date(now)).toISOString(), expected, now);
});

test('consecutive nights cover every merge once, on either side of the boundary', (t) => {
  const { directory, commit } = repository(t);
  const old = commit('2026-12-08T12:00:00Z');
  const before = commit('2026-12-10T05:59:59Z');
  // 06:00:01 UTC, written with the offset GitHub records for the person who merged.
  const after = commit('2026-12-10T01:00:01-05:00');
  const night = (now: string) => range('dev', new Date(now), directory);
  assert.deepEqual(night('2026-12-10T07:07:00Z'), { base: old, head: before });
  assert.deepEqual(night('2026-12-10T11:30:00Z'), { base: old, head: before });
  assert.deepEqual(night('2026-12-11T07:07:00Z'), { base: before, head: after });
});

test('a day without merges selects one commit twice, and no source', (t) => {
  const { directory, commit } = repository(t);
  const last = commit('2026-12-08T12:00:00Z');
  commit('2026-12-10T06:30:00Z');
  const { base, head } = range('dev', new Date('2026-12-10T07:07:00Z'), directory);
  assert.deepEqual([base, head], [last, last]);
  assert.deepEqual(changes(base, head, directory).files, []);
});

test('only commits that were on the branch itself count', (t) => {
  const { directory, commit, merge } = repository(t);
  const start = commit('2026-12-08T12:00:00Z');
  git(['switch', '-q', '-c', 'topic'], directory);
  commit('2026-12-10T05:00:00Z');
  git(['switch', '-q', 'dev'], directory);
  const merged = merge('2026-12-10T08:00:00Z', 'topic');
  const night = (now: string) => range('dev', new Date(now), directory);
  assert.deepEqual(night('2026-12-10T09:00:00Z'), { base: start, head: start });
  assert.deepEqual(night('2026-12-11T07:07:00Z'), { base: start, head: merged });
});

test('a branch with no commit by the boundary fails by name', (t) => {
  const { directory, commit } = repository(t);
  commit('2026-12-10T05:00:00Z');
  assert.throws(
    () => range('dev', new Date('2026-12-10T07:07:00Z'), directory),
    /dev has no commit by 2026-12-09T06:00:00\.000Z/u,
  );
});
