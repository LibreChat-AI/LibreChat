import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { named, newest, readLayers, readTags, readToken } from './extraction-version.mjs';

const chart = readFileSync(
  new URL('../../helm/librechat/templates/_helpers.tpl', import.meta.url),
  'utf8',
);

test('reads the version that the chart names', () => {
  assert.match(named(chart), /^\d+\.\d+$/);
  assert.throws(() => named(chart.replaceAll('code-interpreter-extraction', 'other')));
});

test('compares versions as numbers and leaves other tags and protocols out', () => {
  const tags = ['main', 'buildcache', 'sha-1.999', '1.99', '1.340', '1.335', '2.400', '11.500'];
  assert.equal(newest('1.335', tags), '1.340');
  assert.throws(() => newest('1.335', ['main', '2.400']), /no version 1\.x/);
});

test('reads every page of the tags', async () => {
  const asked = [];
  const pages = [
    { body: { token: 'token' } },
    { body: { tags: ['1.1'] }, link: '</v2/image/tags/list?last=1.1>; rel="next"' },
    { body: { tags: ['1.2'] } },
  ];
  const request = async (url, token) => {
    asked.push([url, token]);
    const { body, link } = pages[asked.length - 1];
    return { json: async () => body, headers: new Headers(link ? { link } : {}) };
  };
  const tags = await readTags(await readToken(request), request);
  assert.deepEqual(tags, ['1.1', '1.2']);
  assert.deepEqual(asked[2], ['https://ghcr.io/v2/image/tags/list?last=1.1', 'token']);
});

test('tells versions apart by their files, on every platform', async () => {
  const build = (architecture, digest) => ({ digest, platform: { os: 'linux', architecture } });
  const note = { digest: 'note', platform: { os: 'unknown', architecture: 'unknown' } };
  const answers = {
    1.1: { manifests: [build('amd64', 'a1'), build('arm64', 'b1'), note] },
    1.2: { manifests: [build('arm64', 'b2'), build('amd64', 'a2')] },
    1.3: { manifests: [build('amd64', 'a1'), build('arm64', 'b3')] },
    a1: { layers: [{ digest: 'base' }, { digest: 'app' }] },
    a2: { layers: [{ digest: 'base' }, { digest: 'app' }] },
    b1: { layers: [{ digest: 'arm' }] },
    b2: { layers: [{ digest: 'arm' }] },
    b3: { layers: [{ digest: 'arm-new' }] },
  };
  const layers = (version) =>
    readLayers(version, 'token', async (url) => ({
      json: async () => answers[url.split('/').pop()],
    }));
  assert.equal(await layers('1.1'), await layers('1.2'));
  assert.notEqual(await layers('1.1'), await layers('1.3'));
});
