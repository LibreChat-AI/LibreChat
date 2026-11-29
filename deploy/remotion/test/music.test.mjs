import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEntry, sha256 } from '../scripts/musicManifest.mjs';
import { MUSIC_TRACKS } from '../src/storyboard.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'music', 'manifest.json'), 'utf8'));
const candidates = JSON.parse(readFileSync(path.join(root, 'music', 'candidates.json'), 'utf8'));

test('every manifest entry is CC0 or public domain and complete', () => {
  for (const t of manifest.tracks) assert.deepEqual(checkEntry(t), []);
  assert.deepEqual(manifest.allowedLicences, ['CC0-1.0', 'PD']);
});

test('entries with an attribution licence or no licence are rejected', () => {
  const ok = manifest.tracks[0];
  for (const licence of ['CC-BY-4.0', 'CC-BY-SA-3.0', 'Custom', '', undefined]) {
    assert.ok(checkEntry({ ...ok, licence }).some((p) => p.includes('not CC0 or public domain')));
  }
});

test('every bundled mp3 is in the manifest with a matching hash, and vice versa', () => {
  const files = readdirSync(path.join(root, 'public', 'music')).filter((f) => f.endsWith('.mp3'));
  assert.deepEqual(files.map((f) => f.slice(0, -4)).sort(), manifest.tracks.map((t) => t.id).sort());
  for (const t of manifest.tracks) {
    assert.equal(sha256(readFileSync(path.join(root, t.file))), t.sha256, t.id);
  }
});

test('the manifest ids are the tracks the storyboard accepts', () => {
  assert.deepEqual(manifest.tracks.map((t) => t.id).sort(), [...MUSIC_TRACKS].sort());
});

test('candidate sources are CC0 or public domain only', () => {
  for (const c of candidates.candidates) {
    assert.ok(candidates.allowedLicences.includes(c.licence), c.source);
    assert.match(c.url, /^https:\/\//);
  }
});
