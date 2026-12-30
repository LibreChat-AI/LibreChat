import { createWidthReader } from '../width';

describe('createWidthReader', () => {
  it('takes the width of the frame for an echo, also one that comes late', () => {
    const widths = createWidthReader(738);
    expect(widths.read(738)).toBeUndefined();
    for (const width of [500, 350, 500, 738]) widths.resized(width);
    for (const late of [350, 500, 501, 738]) expect(widths.read(late)).toBeUndefined();
  });

  it('allows for a frame that is not a whole number of pixels wide', () => {
    expect(createWidthReader(737.5).read(738)).toBeUndefined();
  });

  it('takes any other width for a wish, also the one from the start again', () => {
    const widths = createWidthReader(738);
    for (const width of [640, 400, 640, 738]) {
      expect(widths.read(width)).toBe(width);
      widths.resized(width);
      expect(widths.read(width)).toBeUndefined();
    }
  });

  it('keeps a wish while there is less room', () => {
    const widths = createWidthReader(738);
    expect(widths.read(640)).toBe(640);
    for (const width of [640, 350]) {
      widths.resized(width);
      expect(widths.read(width)).toBeUndefined();
    }
  });

  it('reads nothing from a report without a usable width, and forgets it', () => {
    const widths = createWidthReader(738);
    for (const width of [undefined, 0, -1, NaN, Infinity]) {
      expect(widths.read(width)).toBeUndefined();
    }
    for (const width of [350, 738]) widths.resized(width);
    expect(widths.read(350)).toBeUndefined();
  });
});
