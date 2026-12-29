import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { differ, plan } from './documents-release.mts';

const unread = (): never => {
  throw new Error('compared without need');
};

test('leaves the first publish to a maintainer', async () => {
  const result = await plan({ committed: '0.1.0', published: null, differs: unread });
  assert.ok('reason' in result);
});

test('publishes the committed version of a new series', async () => {
  const published = ['0.1.0', '0.1.1'];
  assert.deepEqual(await plan({ committed: '0.2.0', published, differs: unread }), {
    version: '0.2.0',
  });
});

test('publishes a changed build as the next patch of its series', async () => {
  const compared: string[] = [];
  const result = await plan({
    committed: '0.1.0',
    published: ['0.0.0-stage', '0.1.0', '0.1.10', '0.1.9', '0.2.4', '0.1.11-rc.1'],
    differs: async (version) => compared.push(version) > 0,
  });
  assert.deepEqual(result, { version: '0.1.11' });
  assert.deepEqual(compared, ['0.1.10']);
});

test('publishes nothing for an unchanged build', async () => {
  const result = await plan({
    committed: '0.1.0',
    published: ['0.0.0-stage', '0.1.0'],
    differs: async () => false,
  });
  assert.deepEqual(result, { reason: 'The build equals 0.1.0.' });
});

test('accepts release versions only', async () => {
  await assert.rejects(plan({ committed: '0.1.0-next.1', published: [], differs: unread }));
});

test('compares names and contents', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'documents-release-test-'));
  try {
    const [a, b] = ['a', 'b'].map((name) => path.join(scratch, name));
    for (const directory of [a, b]) {
      mkdirSync(path.join(directory, 'cmaps'), { recursive: true });
      writeFileSync(path.join(directory, 'worker.cjs'), 'one');
      writeFileSync(path.join(directory, 'cmaps', 'H.bcmap'), 'one');
    }
    assert.equal(differ(a, b), false);
    writeFileSync(path.join(b, 'worker.cjs'), 'two');
    assert.equal(differ(a, b), true);
    writeFileSync(path.join(b, 'worker.cjs'), 'one');
    writeFileSync(path.join(b, 'cmaps', 'H.bcmap'), 'two');
    assert.equal(differ(a, b), true);
    writeFileSync(path.join(b, 'cmaps', 'H.bcmap'), 'one');
    assert.equal(differ(a, b), false);
    writeFileSync(path.join(b, 'chunk.cjs'), '');
    assert.equal(differ(a, b), true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
