import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { generatedImageNames, prepareImageUpload } from './format';
import { resizeImageBuffer } from './resize';

const jpeg = async (width = 8, height = 8): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#d22' } })
    .jpeg()
    .toBuffer();

const hash = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

describe('prepareImageUpload', () => {
  it('turns JPEG bytes with a PNG filename into an actual PNG', async () => {
    const image = await prepareImageUpload({
      buffer: await jpeg(),
      fileName: 'photo.png',
      outputType: 'png',
    });

    expect(image.fileName).toBe('photo.png');
    expect((await sharp(image.buffer).metadata()).format).toBe('png');
    expect(image.sha256).toBe(hash(image.buffer));
  });

  it('encodes a picture once when its bytes already have the target format', async () => {
    const buffer = await jpeg();
    const image = await prepareImageUpload({
      buffer,
      fileName: 'photo.JPEG',
      outputType: 'jpeg',
    });
    const resized = await resizeImageBuffer(buffer, 'high');

    expect(image.fileName).toBe('photo.JPEG');
    expect(image.buffer.equals(resized.buffer)).toBe(true);
  });

  it.each(['photo.jpg', 'photo', 'photo.png.jpg'])(
    'gives the filename %s the extension of the format',
    async (fileName) => {
      const image = await prepareImageUpload({
        buffer: await jpeg(),
        fileName,
        outputType: 'webp',
      });

      expect(image.fileName).toBe(fileName === 'photo.png.jpg' ? 'photo.png.webp' : 'photo.webp');
      expect((await sharp(image.buffer).metadata()).format).toBe('webp');
    },
  );

  it('fits the picture into the size for the resolution and the endpoint', async () => {
    const buffer = await jpeg(4000, 1000);
    const size = async (options: Partial<Parameters<typeof prepareImageUpload>[0]>) => {
      const { width, height } = await prepareImageUpload({
        buffer,
        fileName: 'a.webp',
        ...options,
      });
      return [width, height];
    };

    expect(await size({})).toEqual([2000, 500]);
    expect(await size({ endpoint: 'anthropic' })).toEqual([1568, 392]);
    expect(await size({ resolution: 'low' })).toEqual([512, 128]);
  });

  it('caps converted and same-format filenames to 255 UTF-8 bytes while preserving prefix and extension', async () => {
    const fileId = '12345678-1234-4321-8123-123456789abc';
    const longInput = `${fileId}__${'中'.repeat(72)}.jpeg`;
    const converted = await prepareImageUpload({
      buffer: await jpeg(),
      fileName: longInput,
      outputType: 'webp',
    });
    expect(Buffer.byteLength(converted.fileName, 'utf8')).toBeLessThanOrEqual(255);
    expect(converted.fileName.startsWith(`${fileId}__`)).toBe(true);
    expect(converted.fileName.endsWith('.webp')).toBe(true);

    const sameFormat = await prepareImageUpload({
      buffer: await jpeg(),
      fileName: longInput,
      outputType: 'jpeg',
    });
    expect(Buffer.byteLength(sameFormat.fileName, 'utf8')).toBeLessThanOrEqual(255);
    expect(sameFormat.fileName.startsWith(`${fileId}__`)).toBe(true);
    expect(sameFormat.fileName.endsWith('.jpeg')).toBe(true);
  });

  it('refuses bytes that are no picture with InvalidImageError (422) and unsupported output formats with Error', async () => {
    await expect(
      prepareImageUpload({ buffer: Buffer.from('invalid'), fileName: 'a.png', outputType: 'png' }),
    ).rejects.toMatchObject({
      name: 'InvalidImageError',
      message: 'com_error_files_invalid_image',
      userErrorStatusCode: 422,
    });
    await expect(
      prepareImageUpload({ buffer: await jpeg(), fileName: 'a.tiff', outputType: 'tiff' }),
    ).rejects.toThrow('Unsupported image output type: tiff');
  });
});

describe('generatedImageNames', () => {
  it('keeps an existing extension even when the media type has no known extension', () => {
    expect(generatedImageNames('id', 'résumé.png', null)).toEqual({
      filename: 'résumé.png',
      key: 'id-résumé.png',
    });
  });

  it('caps generated key to 255 UTF-8 bytes while preserving original filename', () => {
    const id = '12345678-1234-4321-8123-123456789abc';
    const original = `${'я'.repeat(110)}.png`;
    const result = generatedImageNames(id, original, 'png');
    expect(result.filename).toBe(original);
    expect(Buffer.byteLength(result.key, 'utf8')).toBeLessThanOrEqual(255);
    expect(result.key.startsWith(`${id}-`)).toBe(true);
    expect(result.key.endsWith('.png')).toBe(true);
  });

  it('requires a known extension for an extensionless name', () => {
    expect(() => generatedImageNames('id', 'output', null)).toThrow('extension');
  });
});
