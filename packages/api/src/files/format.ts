import path from 'path';
import { createHash } from 'node:crypto';
import type { ImageGenerationResolution } from './resolution';
import { capFileName, prefixFileName, replaceFileExtension } from '~/utils/files';
import { changePicture, isKeepable } from './pictures';
import { InvalidImageError } from './upload/errors';
import { isImageDecodeError } from './resize';
import { fitResolution } from './resolution';

/** Keep the producer's filename separate from its unique storage key. */
export function generatedImageNames(
  id: string,
  original: string,
  extension: string | null,
): { filename: string; key: string } {
  if (!path.extname(original) && !extension) {
    throw new Error('Could not determine the generated image extension');
  }
  const filename = path.extname(original) ? original : `${original}.${extension}`;
  return { filename, key: prefixFileName(`${id}-`, filename) };
}

/**
 * Turns an uploaded image upright, fits it into the size that `resolution` allows and writes it in
 * the configured format, with a file name to match.
 */
export async function prepareImageUpload({
  buffer,
  fileName,
  endpoint,
  resolution = 'high',
  outputType = 'webp',
}: {
  buffer: Buffer;
  fileName: string;
  endpoint?: string;
  resolution?: ImageGenerationResolution;
  outputType?: string;
}): Promise<{ buffer: Buffer; fileName: string; width: number; height: number; sha256: string }> {
  if (!isKeepable(outputType)) {
    throw new Error(`Unsupported image output type: ${outputType}`);
  }
  const fit = fitResolution(resolution, endpoint);
  if (buffer.length === 0) {
    throw new InvalidImageError();
  }
  const { buffer: output, facts } = await changePicture(buffer, [
    { upright: true, fit },
    { format: outputType, unlessAlready: true },
  ]).catch((error) => {
    throw isImageDecodeError(error) ? new InvalidImageError() : error;
  });
  const baseName = path.basename(fileName);
  const extension = path.extname(baseName);
  return {
    buffer: output,
    fileName:
      extension.toLowerCase() === `.${outputType}`
        ? capFileName(baseName)
        : replaceFileExtension(baseName, outputType),
    width: facts.width,
    height: facts.height,
    sha256: createHash('sha256').update(output).digest('hex'),
  };
}
