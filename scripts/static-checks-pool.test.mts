/**
 * Unit tests for concurrency and prerequisite-build coordination in
 * `scripts/static-checks-pool.mts`.
 *
 *   node --test scripts/static-checks-pool.test.mts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConcurrencyLimiter,
  parseConcurrency,
  planBuilds,
  runOrderedPool,
  runPlannedBuilds,
} from './static-checks-pool.mts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('parseConcurrency handles defaults, env, flags, serial, and invalid values', () => {
  assert.deepEqual(
    parseConcurrency({
      flagValue: undefined,
      envValue: undefined,
      serial: false,
      defaultConcurrency: 4,
    }),
    { concurrency: 4 },
  );
  assert.deepEqual(
    parseConcurrency({ flagValue: undefined, envValue: '3', serial: false, defaultConcurrency: 4 }),
    { concurrency: 3 },
  );
  assert.deepEqual(
    parseConcurrency({ flagValue: '6', envValue: '3', serial: false, defaultConcurrency: 4 }),
    { concurrency: 6 },
  );
  assert.deepEqual(
    parseConcurrency({ flagValue: undefined, envValue: '4', serial: true, defaultConcurrency: 4 }),
    { concurrency: 1 },
  );
  assert.match(
    parseConcurrency({ flagValue: '2', envValue: undefined, serial: true, defaultConcurrency: 4 })
      .error ?? '',
    /cannot be combined/,
  );
  assert.match(
    parseConcurrency({ flagValue: '0', envValue: undefined, serial: false, defaultConcurrency: 4 })
      .error ?? '',
    /--concurrency must be a positive integer/,
  );
  assert.match(
    parseConcurrency({ flagValue: '-2', envValue: undefined, serial: false, defaultConcurrency: 4 })
      .error ?? '',
    /--concurrency must be a positive integer/,
  );
  assert.match(
    parseConcurrency({
      flagValue: undefined,
      envValue: 'abc',
      serial: false,
      defaultConcurrency: 4,
    }).error ?? '',
    /STATIC_CHECKS_CONCURRENCY must be a positive integer/,
  );
});

test('runOrderedPool runs tasks concurrently up to the limit and emits in input order', async () => {
  const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()];
  const started: number[] = [];
  const emitted: Array<{ item: string; index: number }> = [];
  let active = 0;
  let peak = 0;

  const poolDone = runOrderedPool(
    ['first', 'second', 'third', 'fourth'],
    2,
    async (item, index) => {
      started.push(index);
      active++;
      peak = Math.max(peak, active);
      await gates[index].promise;
      active--;
      return `${item}-ok`;
    },
    (item, _result, index) => {
      emitted.push({ item, index });
    },
  );

  // Two tasks start immediately, proving concurrency without waiting on task 0.
  assert.deepEqual(started, [0, 1]);
  assert.equal(peak, 2);

  // Finishing task 1 before task 0 must buffer output until task 0 completes,
  // while freeing a worker slot to start task 2.
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(emitted, []);
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(peak, 2);

  // Finishing task 0 flushes both 0 and buffered 1 in order and starts task 3.
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    emitted.map((entry) => entry.item),
    ['first', 'second'],
  );
  assert.deepEqual(started, [0, 1, 2, 3]);

  gates[3].resolve();
  gates[2].resolve();
  await poolDone;

  assert.equal(peak, 2);
  assert.deepEqual(
    emitted.map((entry) => entry.item),
    ['first', 'second', 'third', 'fourth'],
  );
});

test('ConcurrencyLimiter caps active tasks and releases slots after errors', async () => {
  const limiter = new ConcurrencyLimiter(2);
  const first = deferred<void>();
  const second = deferred<void>();
  let active = 0;
  let peak = 0;
  let thirdStarted = false;

  const t1 = limiter
    .run(async () => {
      active++;
      peak = Math.max(peak, active);
      await first.promise;
      active--;
      throw new Error('boom');
    })
    .catch((error: Error) => error.message);

  const t2 = limiter.run(async () => {
    active++;
    peak = Math.max(peak, active);
    await second.promise;
    active--;
    return 'ok-2';
  });

  const t3 = limiter.run(async () => {
    thirdStarted = true;
    active++;
    peak = Math.max(peak, active);
    active--;
    return 'ok-3';
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 2);
  assert.equal(thirdStarted, false);

  first.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thirdStarted, true);

  second.resolve();
  const [r1, r2, r3] = await Promise.all([t1, t2, t3]);
  assert.equal(r1, 'boom');
  assert.equal(r2, 'ok-2');
  assert.equal(r3, 'ok-3');
  assert.equal(peak, 2);
});

test('runPlannedBuilds deduplicates builds, runs sibling builds in parallel, and isolates failures', async () => {
  const order = ['build:dp', 'build:ds', 'build:api', 'build:client', 'build:chat'];
  const deps: Record<string, string[]> = {
    'build:dp': [],
    'build:ds': ['build:dp'],
    'build:api': ['build:dp', 'build:ds'],
    'build:client': ['build:dp'],
    'build:chat': ['build:dp', 'build:client'],
  };

  assert.deepEqual(planBuilds(['build:chat', 'build:dp', 'build:chat', 'build:client'], order), [
    'build:dp',
    'build:client',
    'build:chat',
  ]);

  const executed: string[] = [];
  const dsGate = deferred<void>();
  const clientGate = deferred<void>();
  let siblingOverlap = false;
  let inWave2 = 0;

  const runPromise = runPlannedBuilds(
    ['build:dp', 'build:ds', 'build:api', 'build:client', 'build:chat', 'build:client'],
    order,
    deps,
    4,
    async (script) => {
      executed.push(script);
      if (script === 'build:dp') {
        return { ok: true, output: '' };
      }
      if (script === 'build:ds' || script === 'build:client') {
        inWave2++;
        if (inWave2 === 2) siblingOverlap = true;
        await (script === 'build:ds' ? dsGate.promise : clientGate.promise);
        inWave2--;
        if (script === 'build:ds') {
          return { ok: false, output: 'schema compile error' };
        }
        return { ok: true, output: '' };
      }
      return { ok: true, output: '' };
    },
  );

  // Let wave 1 finish and wave 2 start both sibling builds concurrently.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(siblingOverlap, true);

  dsGate.resolve();
  clientGate.resolve();
  const outcomes = await runPromise;

  // Each build ran at most once; build:api was skipped because build:ds failed,
  // while unrelated build:chat still ran and succeeded.
  assert.deepEqual(executed.sort(), ['build:chat', 'build:client', 'build:dp', 'build:ds']);
  assert.equal(outcomes.get('build:dp')?.ok, true);
  assert.equal(outcomes.get('build:client')?.ok, true);
  assert.equal(outcomes.get('build:chat')?.ok, true);
  assert.equal(outcomes.get('build:ds')?.ok, false);
  assert.equal(outcomes.get('build:ds')?.failedScript, 'build:ds');
  assert.equal(outcomes.get('build:api')?.ok, false);
  assert.equal(outcomes.get('build:api')?.failedScript, 'build:ds');
  assert.equal(outcomes.get('build:api')?.output, 'schema compile error');
});
