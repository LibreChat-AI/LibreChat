import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_LICENCES, checkAssetEntry, listFiles, uncovered } from '../scripts/assetLicences.mjs';
import { phosphorNodes, splitIconName } from '../src/iconSets.mjs';
import { BACKDROPS, THEMES } from '../src/storyboard.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'assets', 'manifest.json'), 'utf8'));

test('the manifest allows only permissive or public domain licences', () => {
  assert.deepEqual(manifest.allowedLicences, ALLOWED_LICENCES);
  for (const entry of manifest.entries) assert.deepEqual(checkAssetEntry(entry), []);
});

test('entries with an attribution, custom or missing licence are rejected', () => {
  const ok = manifest.entries[0];
  for (const licence of ['CC-BY-4.0', 'CC-BY-SA-3.0', 'Lottie-Simple-License', 'Unsplash', 'Pixabay', '', undefined]) {
    assert.ok(checkAssetEntry({ ...ok, licence }).some((p) => p.includes('not allowed')), String(licence));
  }
  assert.ok(checkAssetEntry({ ...ok, sourceUrl: 'http://x' }).length > 0);
});

test('every bundled file under public/ and assets/ is covered by a licensed entry', () => {
  assert.deepEqual(uncovered(listFiles(root), manifest.entries), []);
  assert.deepEqual(uncovered(['public/lottie/a.json', 'assets/peeps/x.svg'], manifest.entries), [
    'public/lottie/a.json',
    'assets/peeps/x.svg',
  ]);
});

test('LICENSES.md names every manifest entry source', () => {
  const doc = readFileSync(path.join(root, 'LICENSES.md'), 'utf8');
  for (const entry of manifest.entries) assert.ok(doc.includes(entry.sourceUrl), entry.sourceUrl);
});

test('icon names resolve to a set and a kebab-case name', () => {
  assert.deepEqual(splitIconName('Lucide:Rocket'), { set: 'lucide', name: 'rocket' });
  assert.deepEqual(splitIconName('ph-airplane tilt'), { set: 'ph', name: 'airplane-tilt' });
  assert.deepEqual(splitIconName('lu_heart'), { set: 'lucide', name: 'heart' });
  assert.deepEqual(splitIconName('phone'), { set: null, name: 'phone' });
});

test('a Phosphor svg becomes scaled, filled nodes', () => {
  const nodes = phosphorNodes('<svg viewBox="0 0 256 256"><path d="M1,2" fill="red"/><circle cx="8" cy="8" r="4"/></svg>');
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0][0], 'path');
  assert.equal(nodes[0][1].d, 'M1,2');
  assert.equal(nodes[0][1].fill, 'currentColor');
  assert.equal(nodes[1][1].r, '4');
});

test('new themes and backdrops are registered', () => {
  assert.ok(THEMES.includes('ocean') && THEMES.includes('sand'));
  assert.ok(BACKDROPS.includes('waves') && BACKDROPS.includes('dots'));
});
