import sharp from 'sharp';
import type { Sharp } from 'sharp';
import { inspectPicture, changePicture, verifyPicture, shrinkPicture, MAX_FRAMES } from './steps';

const red = { r: 220, g: 30, b: 30 };
const blue = { r: 20, g: 40, b: 220 };

/** Noise that PNG cannot make small. */
function noise(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = Math.floor(Math.random() * 256);
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

const createSmallPng = (): Promise<Buffer> =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: red } })
    .png()
    .toBuffer();

const createLargePng = async (minBytes: number): Promise<Buffer> => {
  const side = Math.ceil(Math.sqrt(minBytes / 3)) + 16;
  return noise(side, side);
};

/** 60 × 40 pixels: red on the left, blue on the right. */
function halves(): Sharp {
  return sharp({ create: { width: 60, height: 40, channels: 3, background: red } }).composite([
    {
      input: { create: { width: 30, height: 40, channels: 3, background: blue } },
      left: 30,
      top: 0,
    },
  ]);
}

async function animation(frames: number, format: 'gif' | 'webp' = 'gif'): Promise<Buffer> {
  const pages = await Promise.all(
    Array.from({ length: frames }, (_, i) =>
      sharp({
        create: {
          width: 12,
          height: 8,
          channels: 3,
          background: { r: (i * 60) % 256, g: i, b: 9 },
        },
      })
        .png()
        .toBuffer(),
    ),
  );
  return sharp(pages, { join: { animated: true } })
    .toFormat(format)
    .toBuffer();
}

async function colorAt(buffer: Buffer, left: number, top: number): Promise<'red' | 'blue'> {
  const [r, , b] = await sharp(buffer)
    .extract({ left, top, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer();
  return r > b ? 'red' : 'blue';
}

describe('inspectPicture', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'gives the upright size for direction %i',
    async (orientation) => {
      const facts = await inspectPicture(
        await halves().jpeg().withMetadata({ orientation }).toBuffer(),
      );

      expect(facts).toMatchObject({ format: 'jpeg', width: 60, height: 40, orientation, pages: 1 });
      expect(facts.upright).toEqual(
        orientation >= 5 ? { width: 40, height: 60 } : { width: 60, height: 40 },
      );
    },
  );

  it('gives the size of one frame and the number of frames', async () => {
    expect(await inspectPicture(await animation(3))).toMatchObject({
      format: 'gif',
      width: 12,
      height: 8,
      pages: 3,
    });
  });

  it('refuses bytes that are no picture', async () => {
    await expect(inspectPicture(Buffer.from('no picture'))).rejects.toThrow();
  });
});

describe('changePicture', () => {
  it('runs each pass on the result of the one before', async () => {
    const { buffer, facts } = await changePicture(await halves().png().toBuffer(), [
      { fit: { to: 'box', width: 30, height: 30 } },
      { square: true, format: 'webp' },
    ]);

    expect(facts).toMatchObject({ format: 'webp', width: 20, height: 20 });
    expect(await colorAt(buffer, 1, 10)).toBe('red');
    expect(await colorAt(buffer, 18, 10)).toBe('blue');
  });

  it('turns a picture only when the pass asks for it', async () => {
    const photo = await halves().jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const upright = await changePicture(photo, [{ upright: true }]);
    const kept = await changePicture(photo, [{ format: 'png' }]);

    expect(upright.facts).toMatchObject({ width: 40, height: 60 });
    expect(await colorAt(upright.buffer, 20, 5)).toBe('red');
    expect(await colorAt(upright.buffer, 20, 55)).toBe('blue');
    expect(kept.facts).toMatchObject({ width: 60, height: 40 });
  });

  it('cuts and fits the picture as people see it when one pass does it all', async () => {
    const photo = await halves().jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const { buffer, facts } = await changePicture(photo, [
      { upright: true, square: true, fit: { to: 'percentage', percentage: 50 }, format: 'png' },
    ]);

    expect(facts).toMatchObject({ width: 20, height: 20 });
    expect(await colorAt(buffer, 10, 1)).toBe('red');
    expect(await colorAt(buffer, 10, 18)).toBe('blue');
  });

  it('keeps the first frame, or all of them', async () => {
    const input = await animation(3);

    expect((await changePicture(input, [{ format: 'png' }])).facts.pages).toBe(1);
    expect((await changePicture(input, [{ animated: true, format: 'gif' }])).facts.pages).toBe(3);
  });

  it('leaves out a pass whose format the picture already has', async () => {
    const input = await createSmallPng();

    expect((await changePicture(input, [{ format: 'png', unlessAlready: true }])).buffer).toBe(
      input,
    );
    const { facts } = await changePicture(input, [{ format: 'webp', unlessAlready: true }]);
    expect(facts.format).toBe('webp');
  });

  it('puts the overlay where the pass says, and refuses a pass without one', async () => {
    const input = await halves().png().toBuffer();
    const overlay = await sharp({
      create: { width: 10, height: 10, channels: 3, background: blue },
    })
      .png()
      .toBuffer();
    const pass = { overlay: { left: 5, top: 5 } };
    const { buffer } = await changePicture(input, [pass], overlay);

    expect(await colorAt(buffer, 10, 10)).toBe('blue');
    expect(await colorAt(buffer, 2, 2)).toBe('red');
    await expect(changePicture(input, [pass])).rejects.toThrow('The overlay is missing');
  });

  it('writes white under transparent parts, or an alpha channel, as asked', async () => {
    const clear = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { ...red, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const opaque = await changePicture(clear, [{ opaque: true, format: 'png' }]);
    const rgba = await changePicture(await halves().jpeg().toBuffer(), [{ rgba: true }]);

    const [r, g, b] = await sharp(opaque.buffer).removeAlpha().raw().toBuffer();
    expect([r, g, b]).toEqual([255, 255, 255]);
    expect(await sharp(rgba.buffer).metadata()).toMatchObject({
      format: 'png',
      channels: 4,
      space: 'srgb',
    });
  });

  it('keeps plain EXIF only when asked', async () => {
    const input = await halves()
      .jpeg()
      .withExif({ IFD0: { Copyright: 'someone' } })
      .toBuffer();
    const exif = async (keepExif: boolean) =>
      (await sharp((await changePicture(input, [{ keepExif }])).buffer).metadata()).exif;

    expect(await exif(false)).toBeUndefined();
    expect((await exif(true))?.includes('someone')).toBe(true);
  });
});

describe('verifyPicture', () => {
  it('returns the same bytes for a whole picture', async () => {
    for (const input of [await createSmallPng(), await animation(3), await animation(3, 'webp')]) {
      expect((await verifyPicture(input))?.buffer).toBe(input);
    }
  });

  it('refuses a damaged picture, no bytes, and bytes that are no picture', async () => {
    const png = await noise(64, 64);
    const gif = await animation(3);

    expect(await verifyPicture(png.subarray(0, png.length / 2))).toBeNull();
    expect(await verifyPicture(gif.subarray(0, gif.length - 20))).toBeNull();
    expect(await verifyPicture(Buffer.alloc(0))).toBeNull();
    expect(await verifyPicture(Buffer.from('no picture'))).toBeNull();
  });

  it('refuses more frames than the limit', async () => {
    expect((await verifyPicture(await animation(MAX_FRAMES)))?.facts.pages).toBe(MAX_FRAMES);
    expect(await verifyPicture(await animation(MAX_FRAMES + 1))).toBeNull();
  });

  it('converts to the format asked for and gives the size of one frame', async () => {
    const converted = await verifyPicture(await animation(3), { format: 'webp' });
    expect(converted?.facts).toMatchObject({ format: 'webp', width: 12, height: 8, pages: 3 });

    const avif = await halves().avif().toBuffer();
    expect(await verifyPicture(avif)).toBeNull();
    expect((await verifyPicture(avif, { format: 'png' }))?.facts.format).toBe('png');
    expect(await verifyPicture(avif, { format: 'tiff' })).toBeNull();
  });

  it('describes the smaller copy of a picture over the byte limit', async () => {
    const input = await noise(200, 200);
    const picture = await verifyPicture(input, { maxBytes: 30_000 });

    expect(picture?.buffer.length).toBeLessThanOrEqual(30_000);
    const { width } = await sharp(picture?.buffer).metadata();
    expect(picture?.facts.width).toBe(width);
    expect(width).toBeLessThan(200);
  });

  it('keeps to the byte limit when the conversion makes a picture larger', async () => {
    const input = await sharp(await noise(200, 200))
      .jpeg({ quality: 40 })
      .toBuffer();
    const picture = await verifyPicture(input, { format: 'png', maxBytes: 30_000 });

    expect(input.length).toBeLessThan(30_000);
    expect(picture?.facts.format).toBe('png');
    expect(picture?.buffer.length).toBeLessThanOrEqual(30_000);
  });
});

describe('shrinkPicture', () => {
  it('returns the original buffer untouched when it already fits', async () => {
    const small = await createSmallPng();
    const result = await shrinkPicture(small, 5 * 1024 * 1024);
    expect(result).toBe(small);
  });

  it('returns the original buffer when the limit is not positive', async () => {
    const small = await createSmallPng();
    expect(await shrinkPicture(small, 0)).toBe(small);
  });

  it('downscales an oversized image to fit within the byte limit', async () => {
    const maxBytes = 200 * 1024;
    const large = await createLargePng(maxBytes * 4);
    expect(large.length).toBeGreaterThan(maxBytes);

    const result = await shrinkPicture(large, maxBytes);

    expect(result.length).toBeLessThanOrEqual(maxBytes);
    const metadata = await sharp(result).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBeGreaterThan(0);
    expect(metadata.height).toBeGreaterThan(0);
  });

  it('preserves the original aspect ratio while downscaling', async () => {
    const maxBytes = 150 * 1024;
    const width = 1600;
    const height = 800;
    const large = await noise(width, height);
    expect(large.length).toBeGreaterThan(maxBytes);

    const result = await shrinkPicture(large, maxBytes);
    const metadata = await sharp(result).metadata();

    expect(result.length).toBeLessThanOrEqual(maxBytes);
    const originalRatio = width / height;
    const resizedRatio = (metadata.width ?? 0) / (metadata.height ?? 1);
    expect(Math.abs(resizedRatio - originalRatio)).toBeLessThan(0.1);
  });

  it('returns the input unchanged when it cannot be decoded as an image', async () => {
    const notAnImage = Buffer.from('this is definitely not an image payload', 'utf-8');
    const result = await shrinkPicture(notAnImage, 4);
    expect(result).toBe(notAnImage);
  });
});
