/**
 * The only code that decodes pictures from outside. LibreChat runs it itself, and the program in
 * `./worker` runs it on its own, so it needs nothing but `sharp`.
 */
import sharp from 'sharp';
import type { Sharp } from 'sharp';

/** The most pixels a picture may have over all its frames: sharp's own limit for one frame. */
export const MAX_PIXELS = 268_402_689;
/** The most frames that are decoded of one picture. */
export const MAX_FRAMES = 500;

/** Formats that every browser shows, so they can be stored as they are. */
const KEEPABLE_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif']);
/** Formats that sharp can write plain EXIF into. */
const EXIF_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

export interface PictureSize {
  width: number;
  height: number;
}

export interface PictureFacts extends PictureSize {
  /** As sharp names it. `heif` stands for AVIF and HEIC, which `compression` tells apart. */
  format?: string;
  compression?: string;
  /** Its size once its EXIF rotation is applied, the way people see it. */
  upright: PictureSize;
  orientation: number;
  pages: number;
}

export type PictureFormat = 'png' | 'jpeg' | 'webp' | 'gif';

/** How large a picture may become. Measured on the upright picture where the pass turns it. */
export type PictureFit =
  /** Inside a box, never enlarged. */
  | { to: 'box'; width: number; height: number }
  /** A short side of at most 768 and a long side of at most `longest`. */
  | { to: 'high'; longest: number }
  | { to: 'percentage'; percentage: number }
  /** To this width, or cut to fill the width and height. Enlarges as well. */
  | { to: 'exactly'; width: number; height?: number };

/** One decoding and one encoding. What a pass leaves out stays as it is. */
export interface PicturePass {
  /** Applies the EXIF rotation. */
  upright?: boolean;
  /** Cuts out the square in the middle. */
  square?: boolean;
  /** Keeps every frame instead of the first one. */
  animated?: boolean;
  fit?: PictureFit;
  /** Puts the overlay of the job on the picture, with its corner here. */
  overlay?: { left: number; top: number };
  /** Fills transparent parts with white. */
  opaque?: boolean;
  /** Writes sRGB with an alpha channel and without a palette. For `png` only. */
  rgba?: boolean;
  /** Keeps plain EXIF where the format can hold it. */
  keepExif?: boolean;
  format?: PictureFormat;
  quality?: number;
  /** Leaves the picture alone when it has `format` already. */
  unlessAlready?: boolean;
}

export interface VerifyOptions {
  /** Converts the picture unless it has this format already. */
  format?: string;
  /** Returns a smaller copy of a picture that has more bytes than this, also once converted. */
  maxBytes?: number;
}

export interface Picture {
  buffer: Buffer;
  facts: PictureFacts;
}

/** What the header says. Pictures over the pixel limit are refused unless `anySize` is set. */
export async function inspectPicture(
  input: Buffer,
  { anySize = false }: { anySize?: boolean } = {},
): Promise<PictureFacts> {
  const { format, compression, width, height, autoOrient, orientation, pages } = await sharp(
    input,
    anySize ? { limitInputPixels: false } : undefined,
  ).metadata();
  return {
    format,
    compression,
    width,
    height,
    upright: { width: autoOrient?.width ?? width, height: autoOrient?.height ?? height },
    orientation: orientation ?? 1,
    pages: pages ?? 1,
  };
}

function fitHigh({ width, height }: PictureSize, longest: number): PictureSize {
  const isPortrait = width < height;
  const [short, long] = isPortrait ? [width, height] : [height, width];
  let shortSide = Math.min(short, 768);
  let longSide = Math.round((long / short) * shortSide);
  if (longSide > longest) {
    longSide = longest;
    /* A very long picture would otherwise round to no width at all, which sharp refuses. */
    shortSide = Math.max(1, Math.round((short / long) * longSide));
  }
  return isPortrait
    ? { width: shortSide, height: longSide }
    : { width: longSide, height: shortSide };
}

function resize(pipeline: Sharp, fit: PictureFit, size: PictureSize): Sharp {
  const inside = (box: PictureSize): Sharp =>
    pipeline.resize({ ...box, fit: 'inside', withoutEnlargement: true });
  switch (fit.to) {
    case 'exactly':
      return pipeline.resize({ width: fit.width, height: fit.height });
    case 'high':
      return inside(fitHigh(size, fit.longest));
    case 'percentage': {
      const scale = fit.percentage / 100;
      return inside({
        width: Math.round(size.width * scale),
        height: Math.round(size.height * scale),
      });
    }
    case 'box':
      return inside({
        width: Math.min(size.width, fit.width),
        height: Math.min(size.height, fit.height),
      });
  }
}

async function runPass(
  { buffer, facts }: Picture,
  pass: PicturePass,
  overlay?: Buffer,
): Promise<Buffer> {
  let pipeline = sharp(buffer, pass.animated ? { animated: true } : undefined);
  let size: PictureSize = pass.upright ? facts.upright : facts;
  if (pass.upright) {
    pipeline = pipeline.rotate();
  }
  if (pass.square) {
    const side = Math.min(size.width, size.height);
    pipeline = pipeline.extract({
      left: Math.floor((size.width - side) / 2),
      top: Math.floor((size.height - side) / 2),
      width: side,
      height: side,
    });
    size = { width: side, height: side };
  }
  if (pass.fit) {
    pipeline = resize(pipeline, pass.fit, size);
  }
  if (pass.overlay) {
    if (!overlay) {
      throw new Error('The overlay is missing');
    }
    pipeline = pipeline.composite([{ input: overlay, ...pass.overlay }]);
  }
  if (pass.opaque) {
    pipeline = pipeline.flatten({ background: '#ffffff' });
  }
  if (pass.keepExif && facts.format && EXIF_FORMATS.has(facts.format)) {
    pipeline = pipeline.keepExif();
  }
  if (pass.rgba) {
    /* The filters keep an opaque channel cheap in a picture that was a PNG before. */
    return pipeline
      .toColourspace('srgb')
      .ensureAlpha()
      .png({ palette: false, adaptiveFiltering: facts.format === 'png' })
      .toBuffer();
  }
  // Lossy WebP can merge nearly identical frames. GIF also combines exact duplicates by default.
  if (pass.animated && pass.format === 'webp') {
    return pipeline.webp({ lossless: true }).toBuffer();
  }
  if (pass.animated && pass.format === 'gif') {
    return pipeline.gif({ keepDuplicateFrames: true }).toBuffer();
  }
  if (pass.format) {
    pipeline = pipeline.toFormat(
      pass.format,
      pass.quality === undefined ? undefined : { quality: pass.quality },
    );
  }
  return pipeline.toBuffer();
}

/** Runs the passes one after the other, each on the result of the one before. */
export async function changePicture(
  input: Buffer,
  passes: readonly PicturePass[],
  overlay?: Buffer,
): Promise<Picture> {
  let picture: Picture = { buffer: input, facts: await inspectPicture(input) };
  for (const pass of passes) {
    if (pass.unlessAlready && picture.facts.format === pass.format) {
      continue;
    }
    const buffer = await runPass(picture, pass, overlay);
    picture = { buffer, facts: await inspectPicture(buffer) };
  }
  return picture;
}

/**
 * Whether a GIF ends cleanly at its `0x3b` trailer, with at least one complete frame and at most
 * `MAX_FRAMES`. libnsgif leaves out truncated frames at the end without an error.
 */
function hasCompleteGifStream(buffer: Buffer): boolean {
  if (buffer.length < 14) {
    return false;
  }
  const signature = buffer.subarray(0, 6).toString('ascii');
  if (signature !== 'GIF87a' && signature !== 'GIF89a') {
    return false;
  }
  let offset = 13;
  const packed = buffer[10];
  if (packed & 0x80) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (offset > buffer.length) {
    return false;
  }
  let frames = 0;
  const skipSubBlocks = (): boolean => {
    while (offset < buffer.length) {
      const length = buffer[offset++];
      if (length === 0) {
        return true;
      }
      offset += length;
      if (offset > buffer.length) {
        return false;
      }
    }
    return false;
  };
  while (offset < buffer.length) {
    const marker = buffer[offset++];
    if (marker === 0x3b) {
      return frames > 0;
    }
    if (marker === 0x21) {
      if (offset >= buffer.length) {
        return false;
      }
      offset += 1;
      if (!skipSubBlocks()) {
        return false;
      }
      continue;
    }
    if (marker === 0x2c) {
      frames += 1;
      if (frames > MAX_FRAMES || offset + 9 > buffer.length) {
        return false;
      }
      const imagePacked = buffer[offset + 8];
      offset += 9;
      if (imagePacked & 0x80) {
        offset += 3 * (1 << ((imagePacked & 0x07) + 1));
      }
      if (offset >= buffer.length) {
        return false;
      }
      offset += 1;
      if (!skipSubBlocks()) {
        return false;
      }
      continue;
    }
    return false;
  }
  return false;
}

/** Check the entire animation before asking the decoder to load more than one frame. */
export function withinPictureLimits(
  input: Buffer,
  { upright, pages, format }: PictureFacts,
): boolean {
  return (
    upright.width > 0 &&
    upright.height > 0 &&
    pages >= 1 &&
    pages <= MAX_FRAMES &&
    upright.width * upright.height * pages <= MAX_PIXELS &&
    (format !== 'gif' || hasCompleteGifStream(input))
  );
}

/** Decodes frames from `page` on without encoding them. A damaged one is an error. */
async function decodeFrames(input: Buffer, page: number, pages: number): Promise<void> {
  if (pages > 0) {
    await sharp(input, {
      page,
      pages,
      sequentialRead: true,
      limitInputPixels: MAX_PIXELS,
    }).stats();
  }
}

/**
 * Makes a picture smaller until it has at most `maxBytes`, in its own proportions and format.
 *
 * The bytes grow roughly with the area, so each attempt aims at the square root of what is too
 * much, with a margin, and starts from the original again. A picture that fits already comes back
 * as it is, and so do bytes that are no picture.
 */
export async function shrinkPicture(input: Buffer, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0 || input.length <= maxBytes) {
    return input;
  }
  const facts = await inspectPicture(input).catch(() => undefined);
  if (!facts?.width || !facts.height) {
    return input;
  }
  let scale = 1;
  let output = input;
  for (let attempt = 0; attempt < 6 && output.length > maxBytes; attempt++) {
    scale *= Math.sqrt(maxBytes / output.length) * 0.9;
    const width = Math.max(1, Math.round(facts.width * scale));
    const height = Math.max(1, Math.round(facts.height * scale));
    output = await sharp(input)
      .resize({ width, height, fit: 'inside', withoutEnlargement: true })
      .toBuffer();
    if (width <= 1 && height <= 1) {
      break;
    }
  }
  return output;
}

/**
 * Decodes every frame once, so that a picture is known to be whole. Returns `null` for one that is
 * damaged, too large, or not a PNG, JPEG, WebP or GIF, unless `format` asks to convert it.
 *
 * The bytes come back as they were when nothing had to be converted or made smaller.
 */
export async function verifyPicture(
  input: Buffer,
  { format, maxBytes = Infinity }: VerifyOptions = {},
): Promise<Picture | null> {
  if (!input.length) {
    return null;
  }
  try {
    const facts = await inspectPicture(input);
    const { pages } = facts;
    if (!withinPictureLimits(input, facts)) {
      return null;
    }
    if (format && format !== facts.format) {
      if (!isKeepable(format)) {
        return null;
      }
      const isAnimated = pages > 1 && (format === 'webp' || format === 'gif');
      const converted = await sharp(input, {
        animated: isAnimated,
        sequentialRead: true,
        limitInputPixels: MAX_PIXELS,
      })
        .toFormat(format)
        .toBuffer();
      if (!isAnimated) {
        await decodeFrames(input, 1, pages - 1);
      }
      const buffer = await shrinkPicture(converted, maxBytes);
      return { buffer, facts: await inspectPicture(buffer) };
    }
    if (!facts.format || !isKeepable(facts.format)) {
      return null;
    }
    if (input.length > maxBytes) {
      /* Making it smaller decodes the first frame. */
      await decodeFrames(input, 1, pages - 1);
      const buffer = await shrinkPicture(input, maxBytes);
      return { buffer, facts: await inspectPicture(buffer) };
    }
    await decodeFrames(input, 0, pages);
    return { buffer: input, facts };
  } catch {
    return null;
  }
}

export function isKeepable(format: string): format is PictureFormat {
  return KEEPABLE_FORMATS.has(format);
}
