import {
  DEFAULT_SHEET_HEIGHT,
  HALF_SHEET_HEIGHT,
  MAX_BACKDROP_OPACITY,
  MAX_SHEET_HEIGHT,
  VELOCITY_HOLD_MS,
  backdropOpacityForHeight,
  computePointerVelocity,
  resolveSheetSnap,
} from '../useSheetGesture';

describe('useSheetGesture helpers', () => {
  it('computes clamped backdrop opacity across heights', () => {
    expect(backdropOpacityForHeight(-10)).toBe(0);
    expect(backdropOpacityForHeight(0)).toBe(0);
    expect(backdropOpacityForHeight(50)).toBe(0.15);
    expect(backdropOpacityForHeight(90)).toBe(0.27);
    expect(backdropOpacityForHeight(100)).toBe(MAX_BACKDROP_OPACITY);
    expect(backdropOpacityForHeight(150)).toBe(MAX_BACKDROP_OPACITY);
  });

  it('computes signed pointer velocity and zeros out holds past VELOCITY_HOLD_MS', () => {
    expect(computePointerVelocity([], 100)).toBe(0);
    expect(computePointerVelocity([{ t: 100, y: 100 }], 110)).toBe(0);
    expect(
      computePointerVelocity(
        [
          { t: 100, y: 100 },
          { t: 140, y: 180 },
        ],
        140 + VELOCITY_HOLD_MS + 1,
      ),
    ).toBe(0);
    expect(
      computePointerVelocity(
        [
          { t: 0, y: 100 },
          { t: 50, y: 140 },
          { t: 100, y: 200 },
        ],
        110,
      ),
    ).toBeCloseTo(1.0, 2);
    expect(
      computePointerVelocity(
        [
          { t: 100, y: 300 },
          { t: 150, y: 220 },
        ],
        160,
      ),
    ).toBeCloseTo(-1.6, 2);
  });

  it.each([
    [
      'cancelled drag always restores startHeight',
      { startHeight: 90, currentHeight: 12, travelY: 600, velocity: 1.5, cancelled: true },
      DEFAULT_SHEET_HEIGHT,
    ],
    [
      'slow drag below 30% closes',
      { startHeight: 90, currentHeight: 25, travelY: 500, velocity: 0.05, cancelled: false },
      'close',
    ],
    [
      'slow drag into half zone snaps to 50%',
      { startHeight: 90, currentHeight: 48, travelY: 320, velocity: 0.05, cancelled: false },
      HALF_SHEET_HEIGHT,
    ],
    [
      'slow drag into default zone snaps to 90%',
      { startHeight: 90, currentHeight: 75, travelY: 120, velocity: 0.05, cancelled: false },
      DEFAULT_SHEET_HEIGHT,
    ],
    [
      'slow drag above 95% snaps to 100%',
      { startHeight: 90, currentHeight: 97, travelY: -60, velocity: -0.05, cancelled: false },
      MAX_SHEET_HEIGHT,
    ],
    [
      'strong downward flick dismisses',
      { startHeight: 90, currentHeight: 82, travelY: 60, velocity: 1.0, cancelled: false },
      'close',
    ],
    [
      'downward flick from 50% dismisses',
      { startHeight: 50, currentHeight: 42, travelY: 40, velocity: 0.6, cancelled: false },
      'close',
    ],
    [
      'moderate short downward flick from 90% steps to 50%',
      { startHeight: 90, currentHeight: 82, travelY: 50, velocity: 0.6, cancelled: false },
      HALF_SHEET_HEIGHT,
    ],
    [
      'moderate upward flick from 50% snaps to 90%',
      { startHeight: 50, currentHeight: 58, travelY: -50, velocity: -0.6, cancelled: false },
      DEFAULT_SHEET_HEIGHT,
    ],
    [
      'strong upward flick from 50% snaps to 100%',
      { startHeight: 50, currentHeight: 62, travelY: -80, velocity: -1.1, cancelled: false },
      MAX_SHEET_HEIGHT,
    ],
    [
      'short jitter below FLICK_MIN_DISTANCE ignores flick velocity',
      { startHeight: 90, currentHeight: 89, travelY: 10, velocity: 1.2, cancelled: false },
      DEFAULT_SHEET_HEIGHT,
    ],
  ])('resolveSheetSnap: %s', (_label, input, expected) => {
    expect(resolveSheetSnap(input)).toBe(expected);
  });
});
