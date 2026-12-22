import zlib from 'zlib';
import sharp from 'sharp';
import { expect, test } from '@playwright/test';
import { prepareGeneratedImage } from '../../../../packages/api/src/files/resize';
import { fileConfigSchema } from '../../../../packages/data-provider/src/file-config';

/** Inserts an ancillary chunk before IEND. C2PA signers store their manifest in `caBX`. */
function withPngChunk(png: Buffer, chunkType: string, data: Buffer): Buffer {
  const iend = png.length - 12;
  const typeAndData = Buffer.concat([Buffer.from(chunkType, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData));
  return Buffer.concat([png.subarray(0, iend), length, typeAndData, crc, png.subarray(iend)]);
}

async function resizeStub(input: Buffer) {
  const resized = await sharp(input)
    .rotate()
    .resize({ width: 768, height: 768, fit: 'inside' })
    .toBuffer();
  const meta = await sharp(resized).metadata();
  return {
    buffer: resized,
    bytes: resized.length,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    type: meta.format ? `image/${meta.format}` : undefined,
  };
}

test('keepOriginal preserves C2PA bytes and overrides resize bounds while false falls back to default resize @scenario:keep-original-preserves-c2pa', async () => {
  const basePng = await sharp({
    create: { width: 1024, height: 1024, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer();
  const signedPng = withPngChunk(basePng, 'caBX', Buffer.from('c2pa manifest store'));

  const parsed = fileConfigSchema.parse({ imageGeneration: { keepOriginal: true, px: 256 } });
  const kept = await prepareGeneratedImage(signedPng, {
    setting: parsed.imageGeneration,
    endpoint: 'openAI',
    resize: resizeStub,
  });

  expect(kept.buffer.equals(signedPng)).toBe(true);
  expect(kept).toMatchObject({
    type: 'image/png',
    width: 1024,
    height: 1024,
    bytes: signedPng.length,
  });

  const disabled = fileConfigSchema.parse({ imageGeneration: { keepOriginal: false } });
  const resized = await prepareGeneratedImage(signedPng, {
    setting: disabled.imageGeneration,
    endpoint: 'openAI',
    resize: resizeStub,
  });

  expect(resized.buffer.includes(Buffer.from('caBX'))).toBe(false);
  expect(resized).toMatchObject({ type: 'image/png', width: 768, height: 768 });
});

test('keepOriginal still converts SVG and reports displayed dimensions for EXIF-rotated JPEG @scenario:keep-original-converts-svg-and-orients-jpeg', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="green"/></svg>',
  );
  const converted = await prepareGeneratedImage(svg, {
    setting: { keepOriginal: true },
    endpoint: 'openAI',
    resize: resizeStub,
  });
  expect(converted.type).toBe('image/png');
  expect(converted.buffer.equals(svg)).toBe(false);

  const rotatedJpeg = await sharp({
    create: { width: 60, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const kept = await prepareGeneratedImage(rotatedJpeg, {
    setting: { keepOriginal: true },
    endpoint: 'openAI',
    resize: resizeStub,
  });
  expect(kept.buffer.equals(rotatedJpeg)).toBe(true);
  expect(kept).toMatchObject({ type: 'image/jpeg', width: 20, height: 60 });
});
