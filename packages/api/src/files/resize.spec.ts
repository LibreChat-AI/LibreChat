import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { promises as fs } from 'fs';
import { Response as UndiciResponse } from 'undici';
import {
  resizeImageToFit,
  resizeImageBuffer,
  describeImageBuffer,
  verifyBase64Image,
  verifyImageBuffer,
  prepareGeneratedImage,
  createImageToolArtifact,
  writeGeneratedImageFile,
  saveDirectGeneratedImage,
  getImageAttachmentContent,
  resolveImageGenerationOutput,
  buildDirectImageUploadRequest,
  shouldBufferGeneratedImageUrl,
} from './resize';
import { MODEL_ONLY_ARTIFACT_KEY, isModelOnlyArtifact } from '~/agents/tools';
import { createRemoteFileDownloader } from '~/storage/url';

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

  it('rejects invalid or truncated generated image bytes before model delivery', async () => {
    await expect(createImageToolArtifact(Buffer.alloc(6 * 1024 * 1024))).rejects.toThrow();
    const raw = randomRawBuffer(64, 64, 3);
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const jpeg = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .jpeg()
      .toBuffer();
    await expect(
      createImageToolArtifact(png.subarray(0, Math.floor(png.length * 0.4))),
    ).rejects.toThrow();
    await expect(
      createImageToolArtifact(jpeg.subarray(0, Math.floor(jpeg.length * 0.4))),
    ).rejects.toThrow();
  });
});

describe('resolveImageGenerationOutput', () => {
  it('defaults omitted or empty object settings to high resolution without keepOriginal', () => {
    expect(resolveImageGenerationOutput(undefined)).toEqual({
      keepOriginal: false,
      resolution: 'high',
    });
    expect(resolveImageGenerationOutput({})).toEqual({
      keepOriginal: false,
      resolution: 'high',
    });
    expect(resolveImageGenerationOutput({ keepOriginal: false })).toEqual({
      keepOriginal: false,
      resolution: 'high',
    });
  });

  it('preserves explicit preset or size settings and strips non-size keys from resolution', () => {
    expect(resolveImageGenerationOutput('low')).toEqual({
      keepOriginal: false,
      resolution: 'low',
    });
    expect(resolveImageGenerationOutput({ keepOriginal: true, px: 256 })).toEqual({
      keepOriginal: true,
      resolution: { px: 256 },
    });
    expect(resolveImageGenerationOutput({ percentage: 80 })).toEqual({
      keepOriginal: false,
      resolution: { percentage: 80 },
      watermark: undefined,
    });
  });

  it('honors a configured label over an explicit keepOriginal option', () => {
    expect(
      resolveImageGenerationOutput(
        { keepOriginal: true },
        { watermark: { enabled: true } },
        'flux',
      ),
    ).toMatchObject({ keepOriginal: false, watermark: { enabled: true } });
    expect(resolveImageGenerationOutput('low', { watermark: { enabled: true } })).toEqual({
      keepOriginal: false,
      resolution: 'low',
      watermark: { enabled: true },
    });
  });
});

describe('describeImageBuffer and prepareGeneratedImage', () => {
  it.each(['png', 'jpeg', 'webp', 'gif'] as const)(
    'describes %s bytes without re-encoding',
    async (format) => {
      const input = await sharp(await createSmallPng())
        .toFormat(format)
        .toBuffer();

      const described = await describeImageBuffer(input);

      expect(described).toEqual({
        buffer: input,
        bytes: input.length,
        width: 8,
        height: 8,
        type: `image/${format}`,
      });
      expect(described?.buffer).toBe(input);
    },
  );

  it('uses displayed dimensions for EXIF-rotated JPEGs without modifying bytes', async () => {
    const jpeg = await sharp({
      create: { width: 40, height: 16, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const described = await describeImageBuffer(jpeg);

    expect(described).toEqual({
      buffer: jpeg,
      bytes: jpeg.length,
      width: 16,
      height: 40,
      type: 'image/jpeg',
    });
  });

  it('returns null for SVG and TIFF so callers convert them', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="green"/></svg>',
    );
    const tiff = await sharp(await createSmallPng())
      .tiff()
      .toBuffer();

    expect(await describeImageBuffer(svg)).toBeNull();
    expect(await describeImageBuffer(tiff)).toBeNull();
  });

  it('does not store a truncated MCP image just because its header is readable', async () => {
    const png = await sharp(randomRawBuffer(64, 64, 3), {
      raw: { width: 64, height: 64, channels: 3 },
    })
      .png()
      .toBuffer();
    await expect(
      prepareGeneratedImage(png.subarray(0, png.length / 2), {
        setting: { keepOriginal: true },
        toolName: 'render_mcp_studio',
        resize: async () => {
          throw new Error('Invalid image');
        },
      }),
    ).rejects.toThrow();
  });

  it('verifyImageBuffer decodes completely once, preserves bytes on matching format, converts once when asked, and rejects truncated PNG/JPEG', async () => {
    const raw = randomRawBuffer(64, 64, 3);
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const jpeg = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .jpeg()
      .toBuffer();

    const kept = await verifyImageBuffer(png, { targetFormat: 'png' });
    expect(kept?.buffer).toBe(png);
    expect(kept?.type).toBe('image/png');

    const converted = await verifyImageBuffer(png, { targetFormat: 'webp' });
    expect(converted?.type).toBe('image/webp');
    expect((await sharp(converted!.buffer).metadata()).format).toBe('webp');

    expect(await verifyImageBuffer(Buffer.alloc(0))).toBeNull();
    expect(await verifyImageBuffer(Buffer.from('!!!', 'base64'))).toBeNull();
    expect(await verifyImageBuffer(png.subarray(0, Math.floor(png.length * 0.4)))).toBeNull();
    expect(await verifyImageBuffer(jpeg.subarray(0, Math.floor(jpeg.length * 0.4)))).toBeNull();
    expect(
      await verifyImageBuffer(png.subarray(0, Math.floor(png.length * 0.4)), {
        targetFormat: 'webp',
      }),
    ).toBeNull();
  });

  it('verifyImageBuffer rejects a cut-off multi-frame GIF and a WebP with an unreadable second frame while accepting valid animations', async () => {
    const w = 32;
    const h = 32;
    const pages = 3;
    const raw = Buffer.alloc(w * h * pages * 4);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 53 + (i >> 8) * 19) & 255;
    }
    const gif = await sharp(raw, {
      raw: { width: w, height: h * pages, channels: 4, pageHeight: h },
    })
      .gif({ delay: [100, 100, 100], loop: 0 })
      .toBuffer();
    const webp = await sharp(raw, {
      raw: { width: w, height: h * pages, channels: 4, pageHeight: h },
    })
      .webp({ lossless: true, delay: [100, 100, 100], loop: 0 })
      .toBuffer();

    const cutGif = gif.subarray(0, Math.floor(gif.length * 0.6));
    const badWebp = Buffer.from(webp);
    const firstAnmf = badWebp.indexOf('ANMF');
    const secondAnmf = badWebp.indexOf('ANMF', firstAnmf + 4);
    const chunkLen = badWebp.readUInt32LE(secondAnmf + 4);
    for (let i = secondAnmf + 40; i < secondAnmf + Math.min(chunkLen, 120); i++) {
      badWebp[i] = 0xff;
    }

    expect((await verifyImageBuffer(gif))?.type).toBe('image/gif');
    expect((await verifyImageBuffer(webp))?.type).toBe('image/webp');
    expect(await verifyImageBuffer(cutGif)).toBeNull();
    expect(await verifyImageBuffer(badWebp)).toBeNull();
    expect(await verifyImageBuffer(cutGif, { targetFormat: 'png' })).toBeNull();
    expect(await verifyImageBuffer(badWebp, { targetFormat: 'png' })).toBeNull();
  });

  it('verifyImageBuffer converts AVIF and TIFF when targetFormat is set while refusing them without conversion', async () => {
    const base = sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 80, b: 140 } },
    });
    const avif = await base.clone().avif().toBuffer();
    const tiff = await base.clone().tiff().toBuffer();

    expect(await verifyImageBuffer(avif)).toBeNull();
    expect(await verifyImageBuffer(tiff)).toBeNull();

    const fromAvif = await verifyImageBuffer(avif, { targetFormat: 'png' });
    const fromTiff = await verifyImageBuffer(tiff, { targetFormat: 'png' });
    expect(fromAvif?.type).toBe('image/png');
    expect(fromTiff?.type).toBe('image/png');
    expect((await sharp(fromAvif!.buffer).metadata()).format).toBe('png');
    expect((await sharp(fromTiff!.buffer).metadata()).format).toBe('png');
  });

  it('verifyBase64Image accepts raw or data-URL base64 and returns null for missing, empty, non-string, invalid, or throwing inputs', async () => {
    const png = await createSmallPng();
    const b64 = png.toString('base64');

    const raw = await verifyBase64Image(b64);
    expect(raw?.type).toBe('image/png');
    expect(raw?.dataUrl).toBe(`data:image/png;base64,${b64}`);
    expect(raw?.source.equals(png)).toBe(true);

    const prefixed = await verifyBase64Image(`data:image/png;base64,${b64}`, {
      targetFormat: 'webp',
    });
    expect(prefixed?.type).toBe('image/webp');
    expect(prefixed?.dataUrl).toMatch(/^data:image\/webp;base64,/);
    expect(prefixed?.source.equals(png)).toBe(true);

    for (const bad of [undefined, null, 42, {}, '', '   ', 'data:image/png;base64,', '!!!']) {
      expect(await verifyBase64Image(bad)).toBeNull();
    }

    const fromSpy = jest.spyOn(Buffer, 'from').mockImplementationOnce(() => {
      throw new Error('decode boom');
    });
    try {
      expect(await verifyBase64Image(b64)).toBeNull();
    } finally {
      fromSpy.mockRestore();
    }
  });

  it('keeps supported rasters when keepOriginal is enabled and falls back to resize for SVG', async () => {
    const png = await createSmallPng();
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="blue"/></svg>',
    );
    const resized = { buffer: png, bytes: png.length, width: 8, height: 8, type: 'image/png' };
    const resize = jest.fn(async () => resized);

    const kept = await prepareGeneratedImage(png, {
      setting: { keepOriginal: true, px: 256 },
      endpoint: 'openAI',
      resize,
    });
    expect(kept.buffer).toBe(png);
    expect(resize).not.toHaveBeenCalled();

    const converted = await prepareGeneratedImage(svg, {
      setting: { keepOriginal: true, px: 256 },
      endpoint: 'openAI',
      resize,
    });
    expect(converted).toBe(resized);
    expect(resize).toHaveBeenCalledWith(svg, { px: 256 }, 'openAI', undefined);
  });

  it('applies watermark after resize only for eligible tools and leaves bytes untouched when off', async () => {
    const png = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 230, g: 235, b: 240 } },
    })
      .png()
      .toBuffer();
    const resized = { buffer: png, bytes: png.length, width: 256, height: 256, type: 'image/png' };
    const resize = jest.fn(async () => resized);

    const off = await prepareGeneratedImage(png, {
      setting: { watermark: { enabled: false } },
      endpoint: 'openAI',
      toolName: 'image_gen_oai',
      resize,
    });
    expect(off.buffer).toBe(png);
    expect(resize).toHaveBeenLastCalledWith(png, 'high', 'openAI', undefined);

    const builtIn = await prepareGeneratedImage(png, {
      setting: { watermark: { enabled: true } },
      endpoint: 'openAI',
      toolName: 'image_gen_oai',
      resize,
    });
    expect(builtIn.buffer.equals(png)).toBe(false);
    expect(resize).toHaveBeenLastCalledWith(png, 'high', 'openAI', { keepExif: true });

    const mcpSkipped = await prepareGeneratedImage(png, {
      setting: { watermark: { enabled: true } },
      endpoint: 'openAI',
      toolName: 'draw_mcp_studio',
      resize,
    });
    expect(mcpSkipped.buffer).toBe(png);

    const mcpIncluded = await prepareGeneratedImage(png, {
      setting: { watermark: { enabled: true, includeMcp: true } },
      endpoint: 'openAI',
      toolName: 'draw_mcp_studio',
      resize,
    });
    expect(mcpIncluded.buffer.equals(png)).toBe(false);
  });

  it('writes legacy Stable Diffusion files atomically with optional watermarking', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-watermark-'));
    try {
      const png = await sharp({
        create: { width: 256, height: 256, channels: 3, background: { r: 230, g: 235, b: 240 } },
      })
        .png()
        .toBuffer();
      const plainPath = path.join(dir, 'plain.png');
      await writeGeneratedImageFile({
        buffer: png,
        filepath: plainPath,
        setting: { watermark: { enabled: false } },
        toolName: 'stable-diffusion',
      });
      expect((await fs.readFile(plainPath)).equals(png)).toBe(true);

      const labelledPath = path.join(dir, 'labelled.png');
      await writeGeneratedImageFile({
        buffer: png,
        filepath: labelledPath,
        setting: { watermark: { enabled: true, text: 'AI-generated' } },
        toolName: 'stable-diffusion',
      });
      const written = await fs.readFile(labelledPath);
      expect(written.equals(png)).toBe(false);
      expect((await sharp(written).metadata()).format).toBe('png');
      expect((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('buffers direct URL image outputs only when watermarking applies', () => {
    expect(shouldBufferGeneratedImageUrl(undefined, 'flux')).toBe(false);
    expect(shouldBufferGeneratedImageUrl({ watermark: { enabled: false } }, 'flux')).toBe(false);
    expect(shouldBufferGeneratedImageUrl({ watermark: { enabled: true } }, 'flux')).toBe(true);
    expect(
      shouldBufferGeneratedImageUrl({ keepOriginal: true, watermark: { enabled: true } }, 'flux'),
    ).toBe(true);

    const directReq = buildDirectImageUploadRequest({
      userId: 'user-1',
      tenantId: 'tenant-a',
      fileStrategy: 'local',
      fileStrategies: { image: 's3' },
      imageGeneration: { watermark: { enabled: true } },
    });
    expect(directReq).toEqual({
      user: { id: 'user-1', tenantId: 'tenant-a' },
      config: {
        fileStrategy: 'local',
        fileStrategies: { image: 's3' },
        fileConfig: { imageGeneration: { watermark: { enabled: true } } },
      },
    });
  });

  it('saveDirectGeneratedImage delegates to processFileURL when off and uses bounded remote reader when enabled', async () => {
    const processFileURL = jest.fn(async () => ({ filepath: '/images/plain.png' }));
    const uploadImageBuffer = jest.fn(async () => ({ filepath: '/images/labelled.png' }));
    const rawBytes = Buffer.from([1, 2, 3, 4]);
    const readRemoteFileBuffer = jest.fn(async () => rawBytes);

    const plain = await saveDirectGeneratedImage({
      imageUrl: 'https://example.com/a.png',
      imageName: 'a.png',
      toolName: 'flux',
      userId: 'user-1',
      fileStrategy: 'local',
      readRemoteFileBuffer,
      processFileURL,
      uploadImageBuffer,
    });
    expect(plain).toEqual({ filepath: '/images/plain.png' });
    expect(processFileURL).toHaveBeenCalledTimes(1);
    expect(readRemoteFileBuffer).not.toHaveBeenCalled();
    expect(uploadImageBuffer).not.toHaveBeenCalled();

    const labelled = await saveDirectGeneratedImage({
      imageUrl: 'https://example.com/b.png',
      imageName: 'b.png',
      toolName: 'flux',
      userId: 'user-1',
      fileStrategy: 'local',
      imageGeneration: { watermark: { enabled: true } },
      readRemoteFileBuffer,
      processFileURL,
      uploadImageBuffer,
    });
    expect(labelled).toEqual({ filepath: '/images/labelled.png' });
    expect(readRemoteFileBuffer).toHaveBeenCalledWith('https://example.com/b.png');
    expect(uploadImageBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'flux',
        resize: false,
        metadata: expect.objectContaining({ buffer: rawBytes, filename: 'b.png' }),
      }),
    );

    const bounded = createRemoteFileDownloader({
      getMaxBytes: () => 2,
      transport: async () =>
        new UndiciResponse(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-length': '4' },
        }),
    });
    await expect(
      saveDirectGeneratedImage({
        imageUrl: 'https://example.com/too-big.png',
        imageName: 'too-big.png',
        toolName: 'flux',
        imageGeneration: { watermark: { enabled: true } },
        readRemoteFileBuffer: bounded.readRemoteFileBuffer,
        processFileURL,
        uploadImageBuffer,
      }),
    ).rejects.toThrow(/too large/i);

    await expect(
      saveDirectGeneratedImage({
        imageUrl: 'https://example.com/missing-reader.png',
        imageName: 'missing-reader.png',
        toolName: 'flux',
        imageGeneration: { watermark: { enabled: true } },
        processFileURL,
        uploadImageBuffer,
      }),
    ).rejects.toThrow(/readRemoteFileBuffer/i);
  });
});

describe('resizeImageBuffer', () => {
  /** Four corners of different colours, so a picture turned the wrong way is noticed. */
  async function createCorners(width: number, height: number): Promise<Buffer> {
    const [w, h] = [Math.ceil(width / 2), Math.ceil(height / 2)];
    const corners = [
      { left: 0, top: 0, background: '#ff0000' },
      { left: width - w, top: 0, background: '#00ff00' },
      { left: 0, top: height - h, background: '#0000ff' },
      { left: width - w, top: height - h, background: '#ffffff' },
    ];
    return sharp({ create: { width, height, channels: 3, background: '#000' } })
      .composite(
        corners.map(({ left, top, background }) => ({
          input: { create: { width: w, height: h, channels: 3, background } },
          left,
          top,
        })),
      )
      .png()
      .toBuffer();
  }

  /** The same pixels, with the note that says how to turn them. */
  const withOrientation = (image: Buffer, orientation: number): Promise<Buffer> =>
    sharp(image).withMetadata({ orientation }).png().toBuffer();

  async function readCorners(image: Buffer): Promise<string[]> {
    const { data, info } = await sharp(image)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => {
      const start = (y * info.width + x) * info.channels;
      return data.toString('hex', start, start + 3);
    };
    const [right, bottom] = [info.width - 1, info.height - 1];
    return [at(0, 0), at(right, 0), at(0, bottom), at(right, bottom)];
  }

  const sizeOf = ({ width, height }: { width: number; height: number }) => [width, height];

  const directions = [1, 2, 3, 4, 5, 6, 7, 8];
  const resolutions = ['high', 'low', { percentage: 50 }, { px: 1100 }] as const;

  describe.each(resolutions.map((value) => [JSON.stringify(value), value] as const))(
    'to %s',
    (_, resolution) => {
      it.each(directions)(
        'gives EXIF direction %i what the already turned image gets',
        async (orientation) => {
          const photo = await withOrientation(await createCorners(1600, 1200), orientation);
          const turned = await sharp(photo).rotate().png().toBuffer();

          const actual = await resizeImageBuffer(photo, resolution);
          const expected = await resizeImageBuffer(turned, resolution);

          expect(sizeOf(actual)).toEqual(sizeOf(expected));
          expect(await readCorners(actual.buffer)).toEqual(await readCorners(turned));
        },
      );
    },
  );

  it.each([
    /* image, direction, result */
    [[4032, 3024], 1, [1024, 768]],
    [[4032, 3024], 6, [768, 1024]],
    [[4032, 3024], 8, [768, 1024]],
    [[3024, 4032], 1, [768, 1024]],
    [[1200, 1200], 6, [768, 768]],
    [[640, 480], 6, [480, 640]],
    [[6000, 1000], 1, [1998, 333]],
    [[6000, 1000], 6, [333, 1998]],
    [[9000, 2], 1, [2000, 1]],
    [[9000, 2], 6, [1, 2000]],
  ])('fits %j with EXIF direction %i into %j', async ([width, height], orientation, size) => {
    const image = await sharp({ create: { width, height, channels: 3, background: '#357' } })
      .withMetadata({ orientation })
      .png()
      .toBuffer();

    expect(sizeOf(await resizeImageBuffer(image, 'high'))).toEqual(size);
  });

  it('keeps the shorter long side for Anthropic', async () => {
    const image = await sharp({
      create: { width: 6000, height: 1000, channels: 3, background: '#357' },
    })
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer();

    expect(sizeOf(await resizeImageBuffer(image, 'high', 'anthropic'))).toEqual([261, 1566]);
  });

  it('refuses a resolution it does not know', async () => {
    await expect(resizeImageBuffer(await createSmallPng(), {})).rejects.toThrow(
      'Invalid resolution parameter',
    );
  });
});
