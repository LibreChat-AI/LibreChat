import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { convertImageBuffer, generatedImageNames } from './format';

const jpeg = async (): Promise<Buffer> =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: '#d22' } })
    .jpeg()
    .toBuffer();

describe('convertImageBuffer', () => {
  it('converts JPEG bytes with a PNG filename into an actual PNG', async () => {
    const input = await jpeg();
    const image = await convertImageBuffer({
      buffer: input,
      type: 'image/jpeg',
      fileName: 'photo.png',
      outputType: 'png',
    });

    expect(image.fileName).toBe('photo.png');
    expect((await sharp(image.buffer).metadata()).format).toBe('png');
    expect(image.sha256).toBe(createHash('sha256').update(image.buffer).digest('hex'));
    expect(image.sha256).not.toBe(createHash('sha256').update(input).digest('hex'));
  });

  it('preserves the buffer when both its type and filename match', async () => {
    const buffer = await jpeg();
    const image = await convertImageBuffer({
      buffer,
      type: 'image/jpeg',
      fileName: 'photo.JPEG',
      outputType: 'jpeg',
    });

    expect(image).toEqual({
      buffer,
      fileName: 'photo.JPEG',
      sha256: createHash('sha256').update(buffer).digest('hex'),
    });
    expect(image.buffer).toBe(buffer);
  });

  it('converts when the resized format is unknown', async () => {
    const image = await convertImageBuffer({
      buffer: await jpeg(),
      fileName: 'photo.png',
      outputType: 'png',
    });

    expect((await sharp(image.buffer).metadata()).format).toBe('png');
  });

  it.each(['photo.jpg', 'photo', 'photo.png.jpg'])(
    'normalizes the filename %s',
    async (fileName) => {
      const image = await convertImageBuffer({
        buffer: await jpeg(),
        type: 'image/jpeg',
        fileName,
        outputType: 'webp',
      });

      expect(image.fileName).toBe(fileName === 'photo.png.jpg' ? 'photo.png.webp' : 'photo.webp');
      expect((await sharp(image.buffer).metadata()).format).toBe('webp');
    },
  );

  it('propagates unexpected conversion failures', async () => {
    await expect(
      convertImageBuffer({
        buffer: Buffer.from('invalid'),
        fileName: 'photo.png',
        outputType: 'png',
      }),
    ).rejects.toThrow();
  });
});

describe('generatedImageNames', () => {
  it('keeps an existing extension even when the media type has no known extension', () => {
    expect(generatedImageNames('id', 'résumé.png', null)).toEqual({
      filename: 'résumé.png',
      key: 'id-résumé.png',
    });
  });

  it('requires a known extension for an extensionless name', () => {
    expect(() => generatedImageNames('id', 'output', null)).toThrow('extension');
  });
});
