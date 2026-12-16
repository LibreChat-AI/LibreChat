import { computeCardOffset, ZERO_MORPH_OFFSET } from '../morph';

describe('computeCardOffset', () => {
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
    document.body.innerHTML = '';
  });

  const rect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;

  it('returns zero offset for null, detached, zero-sized, or off-viewport elements', () => {
    expect(computeCardOffset(null)).toEqual(ZERO_MORPH_OFFSET);

    const detached = document.createElement('div');
    expect(computeCardOffset(detached)).toEqual(ZERO_MORPH_OFFSET);

    const hidden = document.createElement('div');
    document.body.appendChild(hidden);
    jest.spyOn(hidden, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 0, 0));
    expect(computeCardOffset(hidden)).toEqual(ZERO_MORPH_OFFSET);

    const offscreen = document.createElement('div');
    document.body.appendChild(offscreen);
    jest.spyOn(offscreen, 'getBoundingClientRect').mockReturnValue(rect(0, 1200, 300, 250));
    expect(computeCardOffset(offscreen)).toEqual(ZERO_MORPH_OFFSET);
  });

  it('computes a clamped directional offset toward an in-viewport card', () => {
    const topLeftCard = document.createElement('div');
    document.body.appendChild(topLeftCard);
    jest.spyOn(topLeftCard, 'getBoundingClientRect').mockReturnValue(rect(40, 40, 300, 260));
    expect(computeCardOffset(topLeftCard)).toEqual({ x: -28, y: -20 });

    const bottomRightCard = document.createElement('div');
    document.body.appendChild(bottomRightCard);
    jest.spyOn(bottomRightCard, 'getBoundingClientRect').mockReturnValue(rect(1100, 620, 300, 260));
    expect(computeCardOffset(bottomRightCard)).toEqual({ x: 28, y: 20 });

    const nearCenterCard = document.createElement('div');
    document.body.appendChild(nearCenterCard);
    jest.spyOn(nearCenterCard, 'getBoundingClientRect').mockReturnValue(rect(620, 360, 200, 180));
    expect(computeCardOffset(nearCenterCard)).toEqual({ x: 0, y: 0 });
  });
});
