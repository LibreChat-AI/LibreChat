import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverTests, GOLDEN_WEIGHTS, parseArgs, parseShard, partitionTests } from './run.mts';

test('golden shard partitioning covers every discovered test exactly once', () => {
  const all = discoverTests();
  assert.ok(all.length > 0);
  assert.deepEqual(
    all,
    [...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  for (const total of [1, 2, 3, 4]) {
    const shards = Array.from({ length: total }, (_, idx) =>
      partitionTests(all, { index: idx + 1, total }),
    );

    const seen = new Set<string>();
    for (const shard of shards) {
      assert.ok(shard.length > 0, `expected non-empty shard for total=${total}`);
      assert.deepEqual(
        shard,
        [...shard].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      for (const file of shard) {
        assert.equal(seen.has(file), false, `duplicate test ${file} across shards`);
        seen.add(file);
      }
    }

    assert.equal(seen.size, all.length, `dropped tests for total=${total}`);
    assert.deepEqual(
      [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      all,
    );
  }
});

test('golden shard partitioning is deterministic and spreads the heaviest suites', () => {
  const all = discoverTests();
  const firstRun = [1, 2, 3].map((index) => partitionTests(all, { index, total: 3 }));
  const secondRun = [1, 2, 3].map((index) => partitionTests(all, { index, total: 3 }));
  assert.deepEqual(firstRun, secondRun);

  const shardOf = (name: string) => firstRun.findIndex((files) => files.includes(name));
  const heaviest = ['unstarted.test.mts', 'entries.test.mts', 'limits.test.mts'];
  assert.equal(new Set(heaviest.map(shardOf)).size, 3);

  const topSix = [
    'unstarted.test.mts',
    'entries.test.mts',
    'limits.test.mts',
    'worker.test.mts',
    'api.test.mts',
    'redis.test.mts',
  ];
  const counts = [0, 0, 0];
  for (const name of topSix) {
    counts[shardOf(name)] += 1;
  }
  assert.deepEqual(counts, [2, 2, 2]);
});

test('unlisted test files balance deterministically across shards', () => {
  const files = ['alpha.test.mts', 'beta.test.mts', 'gamma.test.mts', 'delta.test.mts'];
  const s1 = partitionTests(files, { index: 1, total: 2 }, GOLDEN_WEIGHTS);
  const s2 = partitionTests(files, { index: 2, total: 2 }, GOLDEN_WEIGHTS);
  assert.equal(s1.length, 2);
  assert.equal(s2.length, 2);
  assert.deepEqual([...s1, ...s2].sort(), [...files].sort());
});

test('parseArgs extracts --shard in both forms and preserves other flags', () => {
  assert.deepEqual(parseArgs([]), { shard: null, args: [] });
  assert.deepEqual(parseArgs(['--test-name-pattern=foo']), {
    shard: null,
    args: ['--test-name-pattern=foo'],
  });
  assert.deepEqual(parseArgs(['--shard', '2/3', '--test-name-pattern=foo']), {
    shard: { index: 2, total: 3 },
    args: ['--test-name-pattern=foo'],
  });
  assert.deepEqual(parseArgs(['--test-reporter=spec', '--shard=1/3']), {
    shard: { index: 1, total: 3 },
    args: ['--test-reporter=spec'],
  });
  assert.deepEqual(parseArgs(['--', '--shard=1/3']), {
    shard: null,
    args: ['--', '--shard=1/3'],
  });
});

test('invalid shard arguments and degenerate inputs fail loudly', () => {
  for (const bad of ['', '0/3', '4/3', '-1/3', '1/0', 'a/b', '1/3/4', '1.5/3', ' 1/3', '1/']) {
    assert.throws(() => parseShard(bad), /Invalid --shard value/);
  }
  assert.throws(() => parseArgs(['--shard']), /Missing value/);
  assert.throws(() => parseArgs(['--shard', '--test-name-pattern=x']), /Missing value/);
  assert.throws(() => parseArgs(['--shard=1/3', '--shard=2/3']), /Duplicate --shard/);
  assert.throws(() => partitionTests([], { index: 1, total: 1 }), /empty test list/);
  assert.throws(
    () => partitionTests(['a.test.mts', 'b.test.mts'], { index: 1, total: 3 }),
    /exceeds discovered test count/,
  );
  assert.throws(
    () => partitionTests(['a.test.mts'], { index: 2, total: 1 }),
    /Invalid shard index/,
  );
});
