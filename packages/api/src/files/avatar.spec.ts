import sharp from 'sharp';
import { logger } from '@librechat/data-schemas';
import type { OverlayOptions } from 'sharp';
import { resizeAvatar as resize } from './avatar';

const resizeAvatar = (params: Omit<Parameters<typeof resize>[0], 'resolveProxy'>) =>
  resize({ ...params, resolveProxy: () => undefined });

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#c33' } }).composite([
    {
      input: {
        create: { width: Math.floor(width / 4), height, channels: 3, background: '#33c' },
      },
      left: 0,
      top: 0,
    },
  ]);

describe('resizeAvatar', () => {
  it('cuts out the middle and writes a small PNG', async () => {
    const input = await picture(400, 200).jpeg().toBuffer();
    const avatar = await resizeAvatar({ userId: 'user', input });

    expect(await sharp(avatar).metadata()).toMatchObject({
      format: 'png',
      width: 150,
      height: 150,
    });
    const [r, , b] = await sharp(avatar).removeAlpha().raw().toBuffer();
    expect(r).toBeGreaterThan(b);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'shows a photo the way its EXIF direction %i says',
    async (orientation) => {
      const corner: OverlayOptions['input'] = {
        create: { width: 200, height: 100, channels: 3, background: '#33c' },
      };
      const photo = await sharp({
        create: { width: 400, height: 200, channels: 3, background: '#c33' },
      })
        .composite([{ input: corner, left: 0, top: 0 }])
        .jpeg()
        .withMetadata({ orientation })
        .toBuffer();
      const turned = await sharp(photo).rotate().png().toBuffer();
      const avatar = await resizeAvatar({ userId: 'user', input: photo });
      const expected = await resizeAvatar({ userId: 'user', input: turned });

      const metadata = await sharp(avatar).metadata();
      expect(metadata).toMatchObject({ width: 150, height: 150 });
      expect(metadata.orientation).toBeUndefined();
      for (const [left, top] of [
        [5, 5],
        [144, 5],
        [5, 144],
        [144, 144],
      ]) {
        const color = async (buffer: Buffer) => {
          const [r, , b] = await sharp(buffer)
            .extract({ left, top, width: 1, height: 1 })
            .removeAlpha()
            .raw()
            .toBuffer();
          return r > b ? 'red' : 'blue';
        };
        expect(await color(avatar)).toBe(await color(expected));
      }
    },
  );

  it('writes the format asked for', async () => {
    const input = await picture(80, 80).png().toBuffer();
    const avatar = await resizeAvatar({ userId: 'user', input, desiredFormat: 'webp' });

    expect((await sharp(avatar).metadata()).format).toBe('webp');
  });

  it('keeps the frames of a GIF', async () => {
    const frames = await Promise.all(
      ['#a00', '#0a0', '#00a'].map((background) =>
        sharp({ create: { width: 40, height: 20, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const input = await sharp(frames, { join: { animated: true } })
      .gif()
      .toBuffer();
    const avatar = await resizeAvatar({ userId: 'user', input });

    expect(await sharp(avatar).metadata()).toMatchObject({
      format: 'gif',
      width: 250,
      height: 250,
      pages: 3,
    });
  });

  it('logs and passes on what it cannot read', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    await expect(
      resizeAvatar({ userId: 'user', input: Buffer.from('no picture') }),
    ).rejects.toThrow();
    expect(error).toHaveBeenCalledWith('Error uploading the avatar:', expect.any(Error));
    error.mockRestore();
  });
});
