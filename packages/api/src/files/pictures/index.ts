import type { Picture, PictureFacts, PicturePass, VerifyOptions } from './steps';
import type { PictureOptions } from './service';
import { InvalidImageError } from '../upload/errors';
import { runElsewhere } from './service';
import * as steps from './steps';

export { MAX_FRAMES, MAX_PIXELS, isKeepable, withinPictureLimits } from './steps';
export type { Picture, PictureFacts, PictureFit, PicturePass, PictureSize } from './steps';
export type { PictureOptions } from './service';

/** What the header of a picture says. Refuses one over the pixel limit unless `anySize` is set. */
export async function inspectPicture(
  input: Buffer,
  { anySize, ...options }: PictureOptions & { anySize?: boolean } = {},
): Promise<PictureFacts> {
  const picture = await runElsewhere(input, { operation: 'inspect', anySize }, options);
  return picture ? picture.facts : steps.inspectPicture(input, { anySize });
}

/** Runs the passes one after the other, each on the result of the one before. */
export async function changePicture(
  input: Buffer,
  passes: PicturePass[],
  { overlay, ...options }: PictureOptions & { overlay?: Buffer } = {},
): Promise<Picture> {
  const job = { operation: 'change', passes } as const;
  const picture = await runElsewhere(input, job, { ...options, overlay });
  return picture ?? steps.changePicture(input, passes, overlay);
}

/**
 * Decodes every frame once, so that a picture is known to be whole. Returns `null` for one that is
 * damaged, too large, or not a PNG, JPEG, WebP or GIF, unless `format` asks to convert it.
 */
export async function verifyPicture(
  input: Buffer,
  options: VerifyOptions = {},
): Promise<Picture | null> {
  try {
    const picture = await runElsewhere(input, { operation: 'verify', ...options });
    return picture ?? (await steps.verifyPicture(input, options));
  } catch (error) {
    if (error instanceof InvalidImageError) {
      return null;
    }
    throw error;
  }
}
