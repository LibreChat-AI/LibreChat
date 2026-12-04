import sharp from 'sharp';
import { resizeImageToFit, createImageToolArtifact, getImageAttachmentContent } from './resize';
import { MODEL_ONLY_ARTIFACT_KEY, isModelOnlyArtifact } from '~/agents/tools';

/** Fills a raw RGB buffer with incompressible noise so the encoded PNG stays large. */
function randomRawBuffer(width: number, height: number, channels: 3 | 4 = 3): Buffer {
  const raw = Buffer.allocUnsafe(width * height * channels);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = Math.floor(Math.random() * 256);
  }
  return raw;
}

/** Encodes a noisy PNG large enough to exceed `minBytes`. */
async function createLargePng(minBytes: number): Promise<Buffer> {
  let size = 512;
  for (let attempt = 0; attempt < 6; attempt++) {
    const channels = 3;
    const png = await sharp(randomRawBuffer(size, size, channels), {
      raw: { width: size, height: size, channels },
    })
      .png()
      .toBuffer();
    if (png.length >= minBytes) {
      return png;
    }
    size *= 2;
  }
  throw new Error('Unable to build a sufficiently large PNG fixture');
}

async function createSmallPng(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer();
}

describe('resizeImageToFit', () => {
  it('returns the original buffer untouched when it already fits', async () => {
    const small = await createSmallPng();
    const result = await resizeImageToFit(small, 5 * 1024 * 1024);
    expect(result).toBe(small);
  });

  it('returns the original buffer when the limit is not positive', async () => {
    const small = await createSmallPng();
    expect(await resizeImageToFit(small, 0)).toBe(small);
  });

  it('downscales an oversized image to fit within the byte limit', async () => {
    const maxBytes = 200 * 1024;
    const large = await createLargePng(maxBytes * 4);
    expect(large.length).toBeGreaterThan(maxBytes);

    const result = await resizeImageToFit(large, maxBytes);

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
    const large = await sharp(randomRawBuffer(width, height), {
      raw: { width, height, channels: 3 },
    })
      .png()
      .toBuffer();
    expect(large.length).toBeGreaterThan(maxBytes);

    const result = await resizeImageToFit(large, maxBytes);
    const metadata = await sharp(result).metadata();

    expect(result.length).toBeLessThanOrEqual(maxBytes);
    const originalRatio = width / height;
    const resizedRatio = (metadata.width ?? 0) / (metadata.height ?? 1);
    expect(Math.abs(resizedRatio - originalRatio)).toBeLessThan(0.1);
  });

  it('returns the input unchanged when it cannot be decoded as an image', async () => {
    const notAnImage = Buffer.from('this is definitely not an image payload', 'utf-8');
    const result = await resizeImageToFit(notAnImage, 4);
    expect(result).toBe(notAnImage);
  });
});

describe('generated image artifacts', () => {
  it('caps base64 size even when decoded PNG bytes are below 5 MiB', async () => {
    const input = await sharp(randomRawBuffer(1200, 1200), {
      raw: { width: 1200, height: 1200, channels: 3 },
    })
      .png()
      .toBuffer();
    expect(input.length).toBeLessThan(5 * 1024 * 1024);
    expect(input.toString('base64').length).toBeGreaterThan(5 * 1024 * 1024);
    const artifact = await createImageToolArtifact(input);
    const modelPart = artifact.content?.[0];
    const storedPart = getImageAttachmentContent(artifact)[0];
    if (modelPart?.type !== 'image_url' || storedPart?.type !== 'image_url') {
      throw new Error('Expected image artifact');
    }
    const encoded = modelPart.image_url.url.split(',')[1];
    expect(encoded.length).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect((await sharp(Buffer.from(encoded, 'base64')).metadata()).format).toBe('png');
    expect(Buffer.from(storedPart.image_url.url.split(',')[1], 'base64')).toEqual(input);
  });

  it.each(['png', 'jpeg', 'webp'] as const)(
    'preserves small %s images and their MIME type',
    async (format) => {
      const input = await sharp(await createSmallPng())
        .toFormat(format)
        .toBuffer();
      const artifact = await createImageToolArtifact(input);
      expect(artifact.imageAttachments).toBeUndefined();
      expect(artifact.content).toEqual([
        {
          type: 'image_url',
          image_url: { url: `data:image/${format};base64,${input.toString('base64')}` },
        },
      ]);
      expect(getImageAttachmentContent(artifact)).toBe(artifact.content);
    },
  );

  it('preserves legacy artifacts and handles missing content', () => {
    const content = [{ type: 'text' as const, text: 'legacy' }];
    expect(getImageAttachmentContent({ content })).toBe(content);
    expect(getImageAttachmentContent({})).toEqual([]);
  });

  it('skips model-only image artifacts while preserving unmarked attachments', () => {
    const image = [{ type: 'image_url' as const, image_url: { url: 'data:image/png;base64,abc' } }];
    expect(getImageAttachmentContent({ [MODEL_ONLY_ARTIFACT_KEY]: true, content: image })).toEqual(
      [],
    );
    expect(
      getImageAttachmentContent({
        [MODEL_ONLY_ARTIFACT_KEY]: true,
        content: image,
        imageAttachments: image,
      }),
    ).toEqual([]);
    expect(getImageAttachmentContent({ [MODEL_ONLY_ARTIFACT_KEY]: false, content: image })).toBe(
      image,
    );
    expect(isModelOnlyArtifact({ [MODEL_ONLY_ARTIFACT_KEY]: true })).toBe(true);
    expect(isModelOnlyArtifact({ [MODEL_ONLY_ARTIFACT_KEY]: 'true' })).toBe(false);
    expect(isModelOnlyArtifact(null)).toBe(false);
    expect(isModelOnlyArtifact(undefined)).toBe(false);
  });

  it('rejects invalid generated image bytes before model delivery', async () => {
    await expect(createImageToolArtifact(Buffer.alloc(6 * 1024 * 1024))).rejects.toThrow();
  });
});
