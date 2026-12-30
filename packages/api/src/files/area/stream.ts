import { logger } from '@librechat/data-schemas';
import { FileSources, ImageEditErrorCode } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ToolInputError } from '~/tools/format';

/**
 * The whole of a stored image, from the download stream of any file strategy. Stops reading as
 * soon as it passes `maxBytes`, whatever the file record said about its size.
 */
export async function readImageStream(
  stream: AsyncIterable<Buffer | string>,
  maxBytes: number = Number.POSITIVE_INFINITY,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      throw new ToolInputError(
        `The image is too large to edit by area (${ImageEditErrorCode.imageTooLarge}).`,
      );
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** Only classify errors opening or reading the selected source, never the provider response. */
export function areaStorageError(error: unknown, source: string): ImageEditErrorCode {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
  const missing =
    (source === FileSources.local && code === 'ENOENT') ||
    (source === FileSources.azure_blob && code === 'BlobNotFound') ||
    ((source === FileSources.s3 || source === FileSources.cloudfront) &&
      (name === 'NoSuchKey' || code === 'NoSuchKey')) ||
    ((source === FileSources.firebase || source === FileSources.cloudfront) &&
      name !== 'NoSuchBucket' &&
      code !== 'NoSuchBucket' &&
      getSafeErrorMetadata(error).status === 404);
  if (missing) {
    return ImageEditErrorCode.sourceNotFound;
  }
  logger.warn('[imageArea] Failed to read source', getSafeErrorMetadata(error));
  return ImageEditErrorCode.checkFailed;
}

/** WebP animation requires the VP8X extended header with its animation flag set. */
export async function animatedWebP(stream: AsyncIterable<Buffer | string>): Promise<boolean> {
  const header = Buffer.alloc(21);
  let offset = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    offset += bytes.copy(header, offset);
    if (offset === header.length) {
      return header.toString('latin1', 8, 16) === 'WEBPVP8X' && (header[20] & 2) !== 0;
    }
  }
  return false;
}
