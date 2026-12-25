import sharp from 'sharp';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { TImageEditShape } from 'librechat-data-provider';
import { MAX_AREA_SOURCE_BYTES, MAX_AREA_SOURCE_PIXELS, MAX_AREA_SOURCE_SIDE } from './turn';

const FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

export interface AreaImage {
  /** Upright bytes, the way the person saw the image when selecting the area. */
  buffer: Buffer;
  width: number;
  height: number;
  format: string;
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
  if (orientation === 1) {
    return { ok: true, image: { buffer, width, height, format } };
  }
  const turned = await sharp(buffer).rotate().toBuffer({ resolveWithObject: true });
  return {
    ok: true,
    image: { buffer: turned.data, width: turned.info.width, height: turned.info.height, format },
  };
}

function drawShape(shape: TImageEditShape, width: number, height: number): string {
  if (shape.type === 'rect') {
    return `<rect x="${shape.x * width}" y="${shape.y * height}" width="${shape.width * width}" height="${shape.height * height}" stroke="none"/>`;
  }
  const size = shape.size * Math.min(width, height);
  const points = shape.points.map(([x, y]) => [x * width, y * height]);
  if (points.length === 1) {
    return `<circle cx="${points[0][0]}" cy="${points[0][1]}" r="${size / 2}" stroke="none"/>`;
  }
  return `<polyline points="${points.join(' ')}" fill="none" stroke-width="${size}"/>`;
}

/**
 * The most pixels an area is drawn at before it is scaled to the image. The cost of drawing long,
 * wide strokes grows with the pixels they cover, and a selection needs no finer edge than this.
 */
const MAX_DRAWN_PIXELS = 500_000;

/** The selected pixels of a `width` by `height` image: one byte each, 255 inside the area. */
export async function drawArea(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<Buffer> {
  const scale = Math.min(1, Math.sqrt(MAX_DRAWN_PIXELS / (width * height)));
  const size = {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
  const drawn = shapes.map((shape) => drawShape(shape, size.width, size.height)).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><rect width="${size.width}" height="${size.height}" fill="#000"/><g fill="#fff" stroke="#fff" stroke-linecap="round" stroke-linejoin="round">${drawn}</g></svg>`;
  const area = await sharp(Buffer.from(svg), { limitInputPixels: false })
    .extractChannel(0)
    .threshold(1)
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  if (scale === 1) {
    return area;
  }
  /* Below half, so scaling never trims the selection; it can grow by under ten source pixels. */
  return sharp(area, { raw: { ...size, channels: 1 } })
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
