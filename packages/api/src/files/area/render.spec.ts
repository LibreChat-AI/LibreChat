import sharp from 'sharp';
import { drawMask } from '../pictures/draw';
import { readAreaImage } from './render';

/** The alpha of one pixel: 0 is selected for editing, 255 is kept. */
async function alphaAt(mask: Buffer, x: number, y: number) {
  const { data, info } = await sharp(mask).raw().toBuffer({ resolveWithObject: true });
  return data[(y * info.width + x) * info.channels + 3];
}

describe('image area drawing', () => {
  it('draws a mask of the image’s size that is transparent in the selected area', async () => {
    const mask = await drawMask(
      [
        { type: 'rect', x: 0, y: 0, width: 0.25, height: 0.5 },
        { type: 'brush', size: 0.2, points: [[0.75, 0.5]] },
      ],
      200,
      100,
    );

    const meta = await sharp(mask).metadata();
    expect([meta.format, meta.width, meta.height, meta.hasAlpha]).toEqual(['png', 200, 100, true]);
    expect(await alphaAt(mask, 10, 10)).toBe(0);
    expect(await alphaAt(mask, 150, 50)).toBe(0);
    expect(await alphaAt(mask, 100, 90)).toBe(255);
  });

  it('keeps the edges of the selection on a large image', async () => {
    const mask = await drawMask([{ type: 'rect', x: 0, y: 0, width: 0.5, height: 1 }], 4000, 3000);

    expect(await alphaAt(mask, 1996, 1500)).toBe(0);
    expect(await alphaAt(mask, 2010, 1500)).toBe(255);
  });

  it('turns a rotated photo upright before its area is drawn', async () => {
    const photo = await sharp({
      create: { width: 40, height: 20, channels: 3, background: '#fff' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const result = await readAreaImage(photo);

    expect(result).toMatchObject({ ok: true, image: { width: 20, height: 40 } });
  });

  it('refuses bytes that are not a PNG, JPEG or WebP, whatever the record says', async () => {
    const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } })
      .gif()
      .toBuffer();

    expect(await readAreaImage(gif)).toMatchObject({ ok: false });
  });
});
