import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const configUrl = new URL('../config/aslan-modern-theme.yaml', import.meta.url);
const assetsUrl = new URL('../../client/public/assets/', import.meta.url);

test('uses only brand-guide colors with accessible light-mode links', async () => {
  const source = await readFile(configUrl, 'utf8');
  const allowed = new Set([
    '255 255 255',
    '237 233 229',
    '242 240 238',
    '223 215 209',
    '210 201 193',
    '170 159 150',
    '98 90 86',
    '39 39 39',
    '28 26 26',
    '12 9 8',
    '0 0 0',
    '255 74 14',
    '255 98 46',
    '224 255 0',
    '236 255 98',
    '0 255 136',
    '255 45 85',
  ]);
  for (const [, value] of source.matchAll(/rgb-[\w-]+: '(\d+ \d+ \d+)'/g)) {
    assert.ok(allowed.has(value), `Non-brand color found: ${value}`);
  }
  assert.match(source, /rgb-page-canvas: '12 9 8'/);
  assert.match(source, /rgb-surface-secondary: '28 26 26'/);
  assert.match(source, /rgb-page-canvas: '242 240 238'/);
  assert.match(source, /rgb-accent-primary: '255 74 14'/);
  assert.match(source, /rgb-text-inverted: '28 26 26'/);
  assert.match(source, /rgb-link-prose: '98 90 86'/);
  assert.match(source, /rgb-link-inline: '98 90 86'/);
  assert.match(source, /rgb-border-light: '223 215 209'/);
});

test('uses native typography, appearance, and landing presentation settings', async () => {
  const source = await readFile(configUrl, 'utf8');
  assert.match(source, /fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif"/);
  assert.match(source, /monoFontFamily: "ui-monospace/);
  assert.match(source, /controlRadius: 0.375rem/);
  assert.match(source, /motionFast: 120ms/);
  assert.match(source, /motionNormal: 180ms/);
  assert.match(source, /welcomeBackdrop: dots/);
  assert.match(source, /landingFooter: composer/);
  assert.match(source, /messageAuthor: always/);
  assert.equal(source.match(/fieldFillStyle: fill/g)?.length, 2);
  assert.doesNotMatch(source, /fieldFillStyle: transparent/);
  assert.doesNotMatch(source, /TerrainCanvas|\.mov|\.mp4/);
});

test('ships the bundled Aslan landing and agent avatar assets', async () => {
  const source = await readFile(configUrl, 'utf8');
  assert.match(source, /url: \/assets\/aslan-horizontal-lockup.svg/);
  assert.match(source, /darkUrl: \/assets\/aslan-horizontal-lockup.svg/);
  assert.match(source, /iconUrl: \/assets\/aslan-social-icon.png/);

  const [mark, avatar, lockup, social, missionAvatar, agentAvatar] = await Promise.all([
    readFile(new URL('aslan-logo.svg', assetsUrl), 'utf8'),
    readFile(new URL('aslan-avatar.svg', assetsUrl), 'utf8'),
    readFile(new URL('aslan-horizontal-lockup.svg', assetsUrl), 'utf8'),
    readFile(new URL('aslan-social-icon.png', assetsUrl)),
    readFile(new URL('aslan-mission-avatar.png', assetsUrl)),
    readFile(new URL('aslan-agent-avatar.png', assetsUrl)),
  ]);
  assert.match(mark, /viewBox="0 0 244 140"/);
  assert.match(avatar, /viewBox="0 0 340 340"/);
  assert.match(avatar, /transform="translate\(48 100\)"/);
  assert.match(lockup, /viewBox="0 0 886 140"/);
  assert.ok(mark.includes('fill="#FF4A0E"'));
  assert.ok(avatar.includes('fill="#FF4A0E"'));
  assert.ok(lockup.includes('fill="#FF4A0E"'));
  assert.ok(!mark.includes('fill="black"'));
  assert.ok(!avatar.includes('fill="black"'));
  assert.ok(!lockup.includes('fill="black"'));
  assert.ok(social.byteLength > 1000);
  assert.equal(social.subarray(1, 4).toString(), 'PNG');
  assert.equal(missionAvatar.subarray(1, 4).toString(), 'PNG');
  assert.equal(agentAvatar.subarray(1, 4).toString(), 'PNG');
  assert.ok(agentAvatar.byteLength > 1000);
  assert.equal(
    createHash('sha256').update(missionAvatar).digest('hex'),
    'b39071b1953283bc9496aea832a59fe50135459a24279f28d83d1a4f7c779783',
  );
});
