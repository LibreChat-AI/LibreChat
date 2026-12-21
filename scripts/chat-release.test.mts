import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { Input } from './chat-release.mts';
import { parseVersions, plan, previousTo, stamp, tagFor, target } from './chat-release.mts';

const published = ['0.0.0-stage', '0.1.0-next.0', '0.1.0-next.1', '0.1.0-next.2', '0.1.0-next.3'];
const input = (extra: Partial<Input>): Input => ({
  tag: 'dev',
  source: '0.1.0-next.5',
  before: () => undefined,
  versions: () => published,
  ...extra,
});
const unread = (): never => {
  throw new Error('read too early');
};

test('only the main and dev branches publish', () => {
  assert.equal(tagFor('refs/heads/main'), 'next');
  assert.equal(tagFor('refs/heads/dev'), 'dev');
  for (const ref of ['refs/heads/dev2', 'refs/tags/dev', 'refs/pull/1/merge', 'dev', undefined]) {
    assert.throws(() => tagFor(ref));
  }
});

test('main keeps the committed version and dev renames it', () => {
  assert.equal(target('0.1.0-next.5', 'next'), '0.1.0-next.5');
  assert.equal(target('0.1.0-next.5', 'dev'), '0.1.0-dev.5');
  assert.equal(target('12.3.45-next.67', 'dev'), '12.3.45-dev.67');
});

test('any other version publishes nothing, without reading git or npm', () => {
  for (const tag of ['dev', 'next'] as const) {
    for (const source of ['0.1.0', '0.1.0-dev.5', '0.1.0-rc.1', '0.1.0-next', 'v0.1.0-next.5']) {
      assert.equal(typeof plan(input({ tag, source, before: unread, versions: unread })), 'string', source);
    }
  }
});

test('main publishes a new version on next, upgrading from the next tag', () => {
  const versions = () => [...published, '0.1.0-dev.4', '0.1.0-dev.5'];
  assert.deepEqual(plan(input({ tag: 'next', before: () => '0.1.0-next.3', versions })), {
    tag: 'next',
    version: '0.1.0-next.5',
    previous: 'next',
  });
});

test('dev publishes a new version on dev, whether pushed or dispatched', () => {
  const expected = { tag: 'dev', version: '0.1.0-dev.5', previous: '0.1.0-next.3' };
  assert.deepEqual(plan(input({ before: () => '0.1.0-next.4' })), expected);
  assert.deepEqual(plan(input({})), expected);
});

test('dev still publishes a version that main has already published', () => {
  const result = plan(input({ versions: () => [...published, '0.1.0-next.5'] }));
  assert.deepEqual(result, { tag: 'dev', version: '0.1.0-dev.5', previous: '0.1.0-next.3' });
});

test('a push that leaves the version alone publishes nothing, without reading npm', () => {
  for (const tag of ['dev', 'next'] as const) {
    const result = plan(input({ tag, before: () => '0.1.0-next.5', versions: unread }));
    assert.match(String(result), /did not change/);
  }
});

test('a re-run or a dispatch for a published version publishes nothing', () => {
  for (const tag of ['dev', 'next'] as const) {
    const versions = () => [...published, `0.1.0-${tag}.5`];
    for (const before of ['0.1.0-next.4', undefined]) {
      assert.match(String(plan(input({ tag, before: () => before, versions }))), /already on npm/);
    }
  }
});

test('a package that was never published waits for a maintainer', () => {
  assert.match(String(plan(input({ versions: () => null }))), /maintainer/);
});

test('the upgrade starts from the newest earlier release of either tag', () => {
  const previous = (...extra: string[]) => previousTo('0.1.0-dev.11', [...published, ...extra]);
  assert.equal(previous('0.1.0-dev.4'), '0.1.0-dev.4');
  assert.equal(previous('0.1.0-dev.10', '0.1.0-dev.9'), '0.1.0-dev.10');
  assert.equal(previous('0.1.0-next.10', '0.1.0-dev.10'), '0.1.0-next.10');
  assert.equal(previous('0.1.0-dev.10', '0.1.0-next.10'), '0.1.0-next.10');
  assert.equal(previous('0.1.0-next.11', '0.1.0-next.12', '0.2.0-dev.0'), '0.1.0-next.3');
  assert.equal(previousTo('0.2.0-dev.0', [...published, '0.1.0-dev.4']), '0.1.0-dev.4');
  assert.equal(previousTo('0.0.1-dev.0', published), 'next');
});

test('only a missing package reads as unpublished', () => {
  assert.deepEqual(parseVersions(0, JSON.stringify(published)), published);
  assert.equal(parseVersions(1, '{"error":{"code":"E404"}}'), null);
  assert.throws(() => parseVersions(1, '{"error":{"code":"E500"}}'));
  for (const output of ['', '[]', '"0.1.0-next.0"', '{"error":{"code":"E404"}}']) {
    assert.throws(() => parseVersions(0, output), output);
  }
  assert.throws(() => parseVersions(1, JSON.stringify(published)));
});

test('the stamp renames the manifest, its tag and its changelog section', () => {
  const manifest = {
    name: '@librechat/chat',
    version: '0.1.0-next.5',
    files: ['dist'],
    publishConfig: { access: 'public', tag: 'next' },
  };
  const files = {
    manifest: `${JSON.stringify(manifest, null, 2)}\n`,
    changelog: '# Changelog\n\n## 0.1.0-next.5\n\n- New\n\n## 0.1.0-next.4\n\n- Old\n',
  };
  assert.deepEqual(stamp(files, 'next'), files);
  const stamped = stamp(files, 'dev');
  assert.deepEqual(JSON.parse(stamped.manifest), {
    ...manifest,
    version: '0.1.0-dev.5',
    publishConfig: { access: 'public', tag: 'dev' },
  });
  assert.deepEqual(Object.keys(JSON.parse(stamped.manifest)), Object.keys(manifest));
  assert.equal(
    stamped.changelog,
    '# Changelog\n\n## 0.1.0-dev.5\n\n- New\n\n## 0.1.0-next.4\n\n- Old\n',
  );
  assert.throws(() => stamp(stamped, 'dev'));
});
