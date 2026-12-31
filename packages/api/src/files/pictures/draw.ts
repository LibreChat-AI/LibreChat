/** What LibreChat draws itself: shapes from numbers and its own label, never a picture from outside. */
import sharp from 'sharp';
import { brushDiameter } from 'librechat-data-provider';
import type { TImageEditShape } from 'librechat-data-provider';

/**
 * The most pixels an area is drawn at before it is scaled to the image. The cost of drawing long,
 * wide strokes grows with the pixels they cover, and a selection needs no finer edge than this.
 */
const MAX_DRAWN_PIXELS = 500_000;

function drawShape(shape: TImageEditShape, width: number, height: number): string {
  if (shape.type === 'rect') {
    return `<rect x="${shape.x * width}" y="${shape.y * height}" width="${shape.width * width}" height="${shape.height * height}" stroke="none"/>`;
  }
  const size = brushDiameter(shape.size, width, height);
  const points = shape.points.map(([x, y]) => [x * width, y * height]);
  if (points.length === 1) {
    return `<circle cx="${points[0][0]}" cy="${points[0][1]}" r="${size / 2}" stroke="none"/>`;
  }
  return `<polyline points="${points.join(' ')}" fill="none" stroke-width="${size}"/>`;
}

export interface DrawnArea {
  /** One byte a pixel, 255 inside the area. */
  pixels: Buffer;
  width: number;
  height: number;
  /** Below 1 when the image is larger than the area is drawn at. */
  scale: number;
}

/** The area of a `width` by `height` image, drawn at a bounded size. */
export async function rasterizeArea(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<DrawnArea> {
  const scale = Math.min(1, Math.sqrt(MAX_DRAWN_PIXELS / (width * height)));
  const size = {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
  const drawn = shapes.map((shape) => drawShape(shape, size.width, size.height)).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><rect width="${size.width}" height="${size.height}" fill="#000"/><g fill="#fff" stroke="#fff" stroke-linecap="round" stroke-linejoin="round">${drawn}</g></svg>`;
  const pixels = await sharp(Buffer.from(svg), { limitInputPixels: false })
    .extractChannel(0)
    .threshold(1)
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  return { pixels, scale, ...size };
}

/** Whether the area selects any pixel. A shape can be too thin to reach one. */
export async function coversPixels(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<boolean> {
  const { pixels } = await rasterizeArea(shapes, width, height);
  return pixels.some((value) => value !== 0);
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

/** A PNG of the image's size that is half red over the selected area and transparent elsewhere. */
export async function drawTint(
  shapes: TImageEditShape[],
  width: number,
  height: number,
): Promise<Buffer> {
  const raw = { width, height, channels: 1 as const };
  const alpha = await sharp(await drawArea(shapes, width, height), { raw })
    .linear(0.5, 0)
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  return sharp({ create: { width, height, channels: 3, background: '#ff0000' } })
    .joinChannel(alpha, { raw })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

/** Renders an SVG of our own at its own size. */
export function drawSvg(svg: string): Promise<Buffer> {
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Raw RGBA pixels of an SVG of our own, at its own size. */
export async function drawSvgPixels(
  svg: string,
): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
