import { clipToolsSchema } from 'librechat-data-provider';
import {
  durationInstruction,
  narrationSec,
  sceneDurationSec,
  storyboardDurationSec,
  toneSpeedFactor,
} from './duration';
import { storyboardSystem } from './prompt';

const words = (count: number): string => Array.from({ length: count }, () => 'کلمه').join(' ');

describe('clip wizard duration helper', () => {
  it('reads Persian at about 2.2 words per second', () => {
    expect(narrationSec(words(22), { lang: 'fa' })).toBeCloseTo(10, 5);
  });

  it('slows or speeds the reading by tone and ignores unknown tones', () => {
    expect(toneSpeedFactor('calm')).toBeLessThan(1);
    expect(toneSpeedFactor('advertising')).toBeGreaterThan(1);
    expect(toneSpeedFactor('nope')).toBe(1);
    expect(toneSpeedFactor()).toBe(1);
    expect(narrationSec(words(22), { tone: 'calm' })).toBeGreaterThan(10);
  });

  it('lasts the type minimum or narration plus 0.6 s, whichever is longer', () => {
    expect(sceneDurationSec(words(2), 3)).toBe(3);
    expect(sceneDurationSec(words(22), 3)).toBe(10.6);
    expect(sceneDurationSec(undefined, 4)).toBe(4);
  });

  it('adds up a storyboard from its scenes', () => {
    const total = storyboardDurationSec([
      { durationSec: 3, narration: words(22) },
      { durationSec: 4 },
    ]);
    expect(total).toBe(14.6);
  });

  it('asks for a target only when one is set or auto is off', () => {
    expect(durationInstruction(90, undefined, true)).toContain('choose it from the depth');
    expect(durationInstruction(90, undefined, true)).not.toContain('about 30 seconds');
    expect(durationInstruction(90, 45, true)).toContain('aim for about 45 seconds');
    expect(durationInstruction(90, undefined, false)).toContain('aim for about 30 seconds');
    expect(durationInstruction(60, 200, true)).toContain('aim for about 60 seconds');
  });

  it('defaults the config lever to automatic and keeps the prompt free of a fixed length', () => {
    const config = clipToolsSchema.parse({});
    expect(config.wizard.duration.auto).toBe(true);
    expect(storyboardSystem(config, {}, 0)).not.toMatch(/aim for about \d+ seconds/);
    expect(storyboardSystem(config, { targetDurationSec: 20 }, 0)).toContain(
      'aim for about 20 seconds',
    );
  });
});
