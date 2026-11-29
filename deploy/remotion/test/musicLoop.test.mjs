import { test } from 'node:test';
import assert from 'node:assert/strict';
import { musicSegments, segmentGain } from '../src/studio/musicLoop.mjs';

test('a clip shorter than the track plays it once, with no loop', () => {
  assert.deepEqual(musicSegments(900, 600), [{ from: 0, frames: 600, fadeIn: 0, fadeOut: 0 }]);
  assert.deepEqual(musicSegments(900, 900), [{ from: 0, frames: 900, fadeIn: 0, fadeOut: 0 }]);
});

test('an unknown track length plays one copy', () => {
  assert.equal(musicSegments(0, 500).length, 1);
  assert.deepEqual(musicSegments(900, 0), []);
});

test('a longer clip repeats the track with crossfades and covers every frame', () => {
  const segs = musicSegments(300, 800, 30);
  assert.deepEqual(segs.map((s) => s.from), [0, 270, 540]);
  assert.equal(segs[0].fadeIn, 0);
  assert.equal(segs[0].fadeOut, 30);
  assert.equal(segs[1].fadeIn, 30);
  assert.equal(segs.at(-1).fadeOut, 0);
  assert.equal(segs.at(-1).from + segs.at(-1).frames, 800);
  for (let i = 1; i < segs.length; i++) assert.ok(segs[i].from <= segs[i - 1].from + segs[i - 1].frames);
});

test('crossfade gains sum to one across an overlap', () => {
  const [a, b] = musicSegments(300, 500, 30);
  for (const f of [0, 10, 20, 30]) {
    const sum = segmentGain(a.frames - 30 + f, a) + segmentGain(f, b);
    assert.ok(Math.abs(sum - 1) < 1e-9, `frame ${f}: ${sum}`);
  }
});

test('the crossfade is clamped for very short tracks', () => {
  const segs = musicSegments(30, 100, 30);
  assert.ok(segs.every((s) => s.fadeIn <= 10 && s.fadeOut <= 10));
});
