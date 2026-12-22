import test from 'node:test';
import assert from 'node:assert/strict';
import type { Row } from './rule.mts';
import { calibrated, verdict } from './rule.mts';

/** A row at 5 ms per query around a median of 100 ms, so a percent is also a millisecond. */
function row(change: number, range: [number, number], rest: Partial<Row> = {}): Row {
  const stats = (p50: number) => ({ p10: p50, p50, p90: p50 });
  return {
    scene: 'plain',
    delayMs: 5,
    point: 'model',
    before: stats(100),
    after: stats(100 * (1 + change)),
    change,
    range,
    ...rest,
  };
}

const same = [row(0.002, [-0.01, 0.012]), row(0.003, [-0.012, 0.014], { point: 'text' })];

test('the same build passes only with 0 inside its range and the range within the noise', () => {
  assert.equal(calibrated(same), true);
  assert.equal(calibrated([row(0, [-0.025, 0.025])]), true);
  assert.equal(calibrated([row(0.013, [0.001, 0.02])]), false);
  assert.equal(calibrated([row(0.009, [-0.004, 0.027])]), false);
});

test('a change whose range overlaps the calibration passes below 2%', () => {
  assert.equal(verdict(row(0.015, [0.005, 0.024]), same), 'yes');
  assert.equal(verdict(row(0.02, [0.005, 0.03]), same), 'no');
});

test('a change whose range lies above the calibration fails, however small it is', () => {
  assert.equal(verdict(row(0.015, [0.013, 0.018]), same), 'no');
});

test('a change whose range lies below the calibration passes as faster', () => {
  assert.equal(verdict(row(-0.02, [-0.03, -0.011]), same), 'faster');
});

test('a row is compared with the calibration of the same point', () => {
  assert.equal(verdict(row(0.015, [0.013, 0.018], { point: 'text' }), same), 'yes');
});

test('without a calibration only the median decides', () => {
  assert.equal(verdict(row(0.015, [0.013, 0.018])), 'yes');
  assert.equal(verdict(row(-0.02, [-0.03, -0.011])), 'yes');
  assert.equal(verdict(row(0.021, [0.013, 0.028])), 'no');
});

test('with no delay a median may be 2 ms slower, unless the same build drifted over 1 ms', () => {
  const slower = (change: number) => row(change, [0, 0.05], { delayMs: 0 });
  assert.equal(verdict(slower(0.02), same), 'yes');
  assert.equal(verdict(slower(0.03), same), 'no');
  assert.equal(verdict(slower(0.03), [row(-0.011, [-0.02, 0.01])]), 'reported only');
});
