import { ImageEditErrorCode } from 'librechat-data-provider';
import { MAX_AREA_SOURCE_BYTES, MAX_AREA_SOURCE_PIXELS, MAX_AREA_SOURCE_SIDE } from './turn';
import { changePicture, inspectPicture } from '../pictures';
import { PictureServiceError } from '../upload/errors';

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
  } catch (error) {
    if (error instanceof PictureServiceError) {
      throw error;
    }
    return { ok: false, code: ImageEditErrorCode.unsupportedImage };
  }
}

async function decodeAreaImage(buffer: Buffer): Promise<AreaImageResult> {
  if (buffer.length > MAX_AREA_SOURCE_BYTES) {
    return { ok: false, code: ImageEditErrorCode.imageTooLarge };
  }
  const { format, width, height, orientation, pages } = await inspectPicture(buffer, {
    anySize: true,
  });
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
  const { buffer: upright, facts } = await changePicture(buffer, [{ upright: true }]);
  return {
    ok: true,
    image: {
      buffer: upright,
      width: facts.width,
      height: facts.height,
      format,
      normalize,
    },
  };
}
