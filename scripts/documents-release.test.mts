import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { differ, isTaken, plan, publish } from './documents-release.mts';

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

test('takes only an existing version for one', () => {
  for (const refusal of [
    'npm error You cannot publish over the previously published versions: 0.1.11.',
    'npm error 403 403 Forbidden - PUT https://registry.npmjs.org/@librechat%2fdocuments - You cannot publish over the previously published versions: 0.1.11.',
    'npm error 409 Conflict - PUT https://registry.npmjs.org/@librechat%2fdocuments - Cannot publish over previously staged version "0.1.7".',
  ])
    assert.equal(isTaken(refusal), true, refusal);
  for (const refusal of [
    'npm error 403 403 Forbidden - PUT https://registry.npmjs.org/@librechat%2fdocuments - You do not have permission to publish "@librechat/documents".',
    'npm error 409 Conflict - PUT https://registry.npmjs.org/@librechat%2fdocuments - Failed to save packument.',
    'npm error Cannot implicitly apply the "latest" tag because previously published version 0.2.0 is higher than the new version 0.1.11.',
    'npm error network read ECONNRESET',
    '',
  ])
    assert.equal(isTaken(refusal), false, refusal);
});

const TAKEN = 'npm error You cannot publish over the previously published versions';

function build(version: string, content: string, gitHead?: string): Buffer {
  const scratch = mkdtempSync(path.join(tmpdir(), 'documents-release-test-'));
  try {
    mkdirSync(path.join(scratch, 'package/dist'), { recursive: true });
    const manifest = JSON.stringify({ name: '@librechat/documents', version, gitHead });
    writeFileSync(path.join(scratch, 'package/package.json'), manifest);
    writeFileSync(path.join(scratch, 'package/dist/worker.cjs'), content);
    execFileSync('tar', ['-czf', 'package.tgz', 'package'], { cwd: scratch });
    return readFileSync(path.join(scratch, 'package.tgz'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A registry that holds these versions and takes others. */
function registry(held: Record<string, Buffer>, refusal = TAKEN) {
  const asked: string[] = [];
  return {
    asked,
    async download(version: string): Promise<Buffer> {
      return held[version];
    },
    publish(directory: string): string | undefined {
      const { version } = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
      asked.push(version);
      return version in held ? refusal : undefined;
    },
  };
}

test('publishes under the number that was chosen', async () => {
  const npm = registry({});
  assert.equal(await publish(build('0.1.11', 'new', 'b'), npm), '0.1.11');
  assert.deepEqual(npm.asked, ['0.1.11']);
});

test('publishes under the next free number when others were faster', async () => {
  const npm = registry({
    '0.1.11': build('0.1.11', 'one', 'a'),
    '0.1.12': build('0.1.12', 'two'),
  });
  assert.equal(await publish(build('0.1.11', 'new', 'b'), npm), '0.1.13');
  assert.deepEqual(npm.asked, ['0.1.11', '0.1.12', '0.1.13']);
});

test('publishes nothing twice', async () => {
  for (const held of [build('0.1.11', 'other', 'b'), build('0.1.11', 'new', 'a')]) {
    const npm = registry({ '0.1.11': held });
    assert.equal(await publish(build('0.1.11', 'new', 'b'), npm), '0.1.11');
    assert.deepEqual(npm.asked, ['0.1.11']);
  }
  const unnamed = registry({ '0.1.11': build('0.1.11', 'other') });
  assert.equal(await publish(build('0.1.11', 'new'), unnamed), '0.1.12');
});

test('gives up at once on any other refusal, and after three numbers', async () => {
  const held = Object.fromEntries(
    ['0.1.11', '0.1.12', '0.1.13'].map((version) => [version, build(version, version)]),
  );
  const refused = registry(held, 'npm error 403 You do not have permission to publish');
  await assert.rejects(publish(build('0.1.11', 'new'), refused), /npm refused 0\.1\.11/);
  assert.deepEqual(refused.asked, ['0.1.11']);
  const full = registry(held);
  await assert.rejects(publish(build('0.1.11', 'new'), full), /3 versions from 0\.1\.11/);
  assert.equal(full.asked.length, 3);
});
