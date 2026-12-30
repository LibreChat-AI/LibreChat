import sharp from 'sharp';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { TImageEditShape } from 'librechat-data-provider';
import { MAX_AREA_SOURCE_BYTES, MAX_AREA_SOURCE_PIXELS, MAX_AREA_SOURCE_SIDE } from './turn';
import { rasterizeArea } from './draw';

const FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

export interface AreaImage {
  /** Upright bytes, the way the person saw the image when selecting the area. */
  buffer: Buffer;
  width: number;
  height: number;
  format: string;
  /** Whether a mask edit must re-encode the source into non-palette sRGB RGBA to match the mask. */
  normalize?: boolean;
}

export type AreaImageResult =
  | { ok: true; image: AreaImage }
  | { ok: false; code: ImageEditErrorCode };

/** Checks the source by its own bytes and applies its rotation. A damaged file is unsupported. */
export async function readAreaImage(buffer: Buffer): Promise<AreaImageResult> {
  try {
    return await decodeAreaImage(buffer);
  } catch {
    return { ok: false, code: ImageEditErrorCode.unsupportedImage };
  }
}

async function decodeAreaImage(buffer: Buffer): Promise<AreaImageResult> {
  if (buffer.length > MAX_AREA_SOURCE_BYTES) {
    return { ok: false, code: ImageEditErrorCode.imageTooLarge };
  }
  const meta = await sharp(buffer, { limitInputPixels: false }).metadata();
  const { format, width, height, orientation = 1, pages = 1 } = meta;
  if (!format || !FORMATS.has(format) || !width || !height || pages > 1) {
    return { ok: false, code: ImageEditErrorCode.unsupportedImage };
  }
  if (width * height > MAX_AREA_SOURCE_PIXELS || Math.max(width, height) > MAX_AREA_SOURCE_SIDE) {
    return { ok: false, code: ImageEditErrorCode.imageTooLarge };
  }
  // Check the PNG IHDR bit depth and colour type on the wire. Sharp also
  // reports four decoded channels for RGB with a transparent colour (tRNS).
  const normalize = format !== 'png' || buffer[24] !== 8 || buffer[25] !== 6;
  if (orientation === 1) {
    return { ok: true, image: { buffer, width, height, format, normalize } };
  }
  const turned = await sharp(buffer).rotate().toBuffer({ resolveWithObject: true });
  return {
    ok: true,
    image: {
      buffer: turned.data,
      width: turned.info.width,
      height: turned.info.height,
      format,
      normalize,
    },
  };
}

/** The selected pixels of a `width` by `height` image: one byte each, 255 inside the area. */
export async function drawArea(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<Buffer> {
  const { pixels, scale, ...size } = await rasterizeArea(shapes, width, height);
  if (scale === 1) {
    return pixels;
  }
  /* Below half, so scaling never trims the selection; it can grow by under ten source pixels. */
  return sharp(pixels, { raw: { ...size, channels: 1 } })
    .resize(width, height, { fit: 'fill', kernel: 'linear' })
    .threshold(64)
    .toColourspace('b-w')
    .raw()
    .toBuffer();
}

/** A PNG mask of the image's size whose selected pixels are transparent, as image APIs expect. */
export async function drawMask(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<Buffer> {
  const raw = { width, height, channels: 1 as const };
  const alpha = await sharp(await drawArea(shapes, width, height), { raw })
    .negate()
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  return sharp({ create: { width, height, channels: 3, background: '#000' } })
    .joinChannel(alpha, { raw })
    .png()
    .toBuffer();
}
