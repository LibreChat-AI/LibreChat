import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, release, tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { slices, workers } from './slices.mjs';

const pilot = import.meta.dirname;
const repo = resolve(pilot, '../..');
const [name = 'frontend', repeat = '3'] = process.argv.slice(2);
const samples = Number(repeat);
assert(Object.hasOwn(slices, name), 'Expected frontend or backend');
assert(Number.isInteger(samples) && samples > 0 && samples <= 10, 'Expected 1–10 samples');
const slice = slices[name];
const cwd = resolve(repo, slice.workspace);
const pinned = readFileSync(resolve(repo, '.nvmrc'), 'utf8').trim();
assert.equal(process.versions.node, pinned, 'Use the repository Node version in .nvmrc');
const require = createRequire(resolve(repo, 'package.json'));
const jest = require.resolve('jest/bin/jest');
const vitest = resolve(pilot, 'node_modules/vitest/vitest.mjs');
assert(existsSync(vitest), 'Run npm ci --omit=peer --prefix scripts/vitest-pilot first');
const fromVitest = createRequire(vitest);
const fromJest = createRequire(require.resolve('jest-environment-jsdom'));
assert.equal(fromVitest.resolve('vite/package.json'), require.resolve('vite/package.json'));
assert.equal(fromVitest.resolve('jsdom/package.json'), fromJest.resolve('jsdom/package.json'));
const lock = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
console.log({
  slice: name,
  node: process.version,
  platform: `${process.platform} ${process.arch} ${release()}`,
  cpus: availableParallelism(),
  workers,
  jest: require('jest/package.json').version,
  swc: require('@swc/jest/package.json').version,
  vitest: fromVitest('vitest/package.json').version,
  vite: fromVitest('vite/package.json').version,
  jsdom: name === 'frontend' ? fromJest('jsdom/package.json').version : 'not used',
  repoLock: lock(resolve(repo, 'package-lock.json')),
  pilotLock: lock(resolve(pilot, 'package-lock.json')),
});

function run(runner, output, cache, phase) {
  const report = resolve(output, `${runner}-${phase}.json`);
  const env = {
    ...process.env,
    CI: 'true',
    NODE_ENV: slice.env,
    NODE_DISABLE_COMPILE_CACHE: '1',
    COVERAGE: 'false',
    FORCE_COLOR: '0',
    PILOT_SLICE: name,
    PILOT_CACHE: cache,
  };
  const args =
    runner === 'jest'
      ? [
          jest,
          '--ci',
          '--coverage=false',
          `--maxWorkers=${workers}`,
          '--cacheDirectory',
          cache,
          '--json',
          '--outputFile',
          report,
          '--runTestsByPath',
          ...slice.files,
        ]
      : [
          vitest,
          'run',
          '--config',
          resolve(pilot, 'config.mjs'),
          '--reporter=json',
          `--outputFile=${report}`,
        ];
  assert.equal(existsSync(cache), phase === 'warm', `Unexpected ${runner} cache state`);
  const start = performance.now();
  const child = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
  const seconds = (performance.now() - start) / 1_000;
  if (child.error) throw child.error;
  assert(existsSync(report), child.stderr || child.stdout || `${runner} exited ${child.status}`);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  const suites = result.testResults.map(({ name }) => relative(cwd, name).replaceAll('\\', '/'));
  assert.deepEqual(suites.sort(), [...slice.files].sort(), `${runner} ran a different file set`);
  const cases = result.testResults.flatMap((suite) =>
    suite.assertionResults.map((test) => ({
      key: JSON.stringify([relative(cwd, suite.name), ...test.ancestorTitles, test.title]),
      status: test.status,
      failures: test.failureMessages,
    })),
  );
  const failed = cases.filter((test) => test.status === 'failed');
  const expectedFailure = name === 'backend' && runner === 'vitest';
  if (expectedFailure) {
    assert.equal(child.status, 1, 'Recheck the backend drop-in result');
    assert.equal(failed.length, 3, 'Recheck the backend mock failures');
    assert(
      failed.every((test) =>
        test.failures.some((message) => /logger\.error\.mockClear is not a function/.test(message)),
      ),
    );
  } else {
    assert.equal(child.status, 0, child.stderr || child.stdout);
  }
  assert.equal(cases.length, result.numPassedTests + failed.length, 'Unexpected non-executed case');
  return {
    seconds,
    keys: cases.map((test) => test.key).sort(),
    passed: result.numPassedTests,
    failed: failed.length,
  };
}

const output = mkdtempSync(resolve(tmpdir(), 'librechat-vitest-pilot-'));
const rows = [];
try {
  for (let sample = 0; sample < samples; sample++) {
    const keys = {};
    const order = sample % 2 === 0 ? ['jest', 'vitest'] : ['vitest', 'jest'];
    for (const runner of order) {
      const cache = resolve(output, `${sample}-${runner}`);
      for (const phase of ['cold', 'warm']) {
        const { seconds, passed, failed, keys: cases } = run(runner, output, cache, phase);
        keys[runner] ??= cases;
        assert.deepEqual(cases, keys[runner], `Case mismatch in ${runner} ${phase} run`);
        const row = {
          sample: sample + 1,
          runner,
          phase,
          seconds: +seconds.toFixed(3),
          passed,
          failed,
        };
        console.log(JSON.stringify(row));
        rows.push(row);
      }
    }
    assert.deepEqual(keys.jest, keys.vitest, 'Jest and Vitest did not run the same cases');
  }
  for (const runner of ['jest', 'vitest']) {
    for (const phase of ['cold', 'warm']) {
      const times = rows
        .filter((row) => row.runner === runner && row.phase === phase)
        .map((row) => row.seconds)
        .sort((a, b) => a - b);
      const median =
        (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
      console.log(
        `${runner} ${phase}: median ${median.toFixed(3)}s (${times[0]}–${times.at(-1)}s)`,
      );
    }
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
