import {
  isImagePainted,
  markImagePainted,
  resetImageCaches,
  cacheImageDimensions,
  parseImageDimensions,
  getCachedImageDimensions,
} from '../dimensions';

describe('dimensions helpers', () => {
  beforeEach(() => {
    resetImageCaches();
  });

  describe('parseImageDimensions', () => {
    it('accepts finite positive numeric and numeric-string pairs', () => {
      expect(parseImageDimensions(800, 450)).toEqual({ width: 800, height: 450 });
      expect(parseImageDimensions('1024', ' 768 ')).toEqual({ width: 1024, height: 768 });
      expect(parseImageDimensions(12.5, 25.5)).toEqual({ width: 12.5, height: 25.5 });
    });

    it.each([
      ['missing both', undefined, undefined],
      ['missing height', 800, undefined],
      ['missing width', undefined, 600],
      ['null values', null, null],
      ['zero width', 0, 600],
      ['zero height', 800, 0],
      ['negative width', -200, 400],
      ['negative height', 400, -200],
      ['NaN', NaN, 400],
      ['Infinity', Infinity, 400],
      ['negative Infinity', 400, -Infinity],
      ['empty strings', '', ''],
      ['whitespace strings', '   ', '400'],
      ['CSS unit strings', '800px', '600px'],
      ['percentage strings', '100%', '50%'],
      ['non-numeric strings', 'auto', 'auto'],
    ])('rejects invalid dimensions (%s)', (_label, width, height) => {
      expect(parseImageDimensions(width, height)).toBeUndefined();
    });
  });

  describe('dimension and paint caches', () => {
    it('caches valid dimensions by URL and ignores invalid entries', () => {
      expect(getCachedImageDimensions('/images/a.png')).toBeUndefined();
      expect(cacheImageDimensions('', 800, 600)).toBeUndefined();
      expect(cacheImageDimensions('/images/a.png', -10, 600)).toBeUndefined();
      expect(getCachedImageDimensions('/images/a.png')).toBeUndefined();

      expect(cacheImageDimensions('/images/a.png', 800, 600)).toEqual({ width: 800, height: 600 });
      expect(getCachedImageDimensions('/images/a.png')).toEqual({ width: 800, height: 600 });

      expect(cacheImageDimensions('/images/a.png', 1024, 512)).toEqual({
        width: 1024,
        height: 512,
      });
      expect(getCachedImageDimensions('/images/a.png')).toEqual({ width: 1024, height: 512 });
    });

    it('tracks painted URLs and resets both caches cleanly', () => {
      expect(isImagePainted('/images/p.png')).toBe(false);
      markImagePainted('');
      expect(isImagePainted('')).toBe(false);

      markImagePainted('/images/p.png');
      cacheImageDimensions('/images/p.png', 300, 200);
      expect(isImagePainted('/images/p.png')).toBe(true);

      resetImageCaches();
      expect(isImagePainted('/images/p.png')).toBe(false);
      expect(getCachedImageDimensions('/images/p.png')).toBeUndefined();
    });

    it('bounds cache size to avoid unbounded memory growth', () => {
      for (let i = 0; i < 505; i++) {
        cacheImageDimensions(`/images/img-${i}.png`, 100 + i, 200);
        markImagePainted(`/images/img-${i}.png`);
      }

      expect(getCachedImageDimensions('/images/img-0.png')).toBeUndefined();
      expect(isImagePainted('/images/img-0.png')).toBe(false);
      expect(getCachedImageDimensions('/images/img-504.png')).toEqual({ width: 604, height: 200 });
      expect(isImagePainted('/images/img-504.png')).toBe(true);
    });
  });
});
