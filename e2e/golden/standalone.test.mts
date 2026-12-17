import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundCases } from './background.mts';
import { setup, UPDATE } from './harness.mts';

/**
 * Background responses on a MongoDB without transactions, held to the recordings that
 * `background.test.mts` makes on a replica set. An update makes those first, so it skips this.
 */
if (!UPDATE) {
  const harness = setup();
  test('MongoDB is not a replica set', async () => {
    const hello = await harness.store.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, undefined);
  });
  backgroundCases(harness, { compareOnly: true });
}
