import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Harness, Options } from './harness.mts';
import type { Setup } from './server.mts';
import { setup, UPDATE } from './harness.mts';

/**
 * Runs cases on a MongoDB without transactions and holds them to the recordings that the same
 * cases make on a replica set. An update makes those recordings first, so it skips this.
 */
export function onStandalone(
  cases: (harness: Harness, options: Options) => void,
  options: Omit<Setup, 'replicated'> = {},
): void {
  if (UPDATE) return;
  const harness = setup(options);
  test('MongoDB is not a replica set', async () => {
    const hello = await harness.store.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, undefined);
  });
  cases(harness, { compareOnly: true });
}
