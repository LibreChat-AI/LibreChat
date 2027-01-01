import path from 'node:path';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { PictureFacts, PicturePass, PictureSize } from './pictures';
import { changePicture, inspectPicture, verifyPicture } from './pictures';
import { InvalidImageError, PictureServiceError } from './upload/errors';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sanitizeFilename } from '~/utils/files';
import { isImageDecodeError } from './resize';
import { sniffImageMimeType } from './mime';
import { stripMetadata } from './metadata';

/** Carries what the chat needs to keep a copy of a picture that an agent looked at. */
export const VIEWED_PICTURE_ARTIFACT_KEY = '__librechat_viewed_picture';

/** A larger PNG is sent as JPEG, so that a paused run can hold several pictures in its state. */
const MAX_COPY_BYTES = 1024 * 1024;
const JPEG_QUALITY = 90;
/** Longest side of the small copy that the model keeps after the picture has left its view. */
const PREVIEW_SIZE = 200;
/** The two formats that every provider takes. GIF and WebP are sent as PNG. */
const COPY_FORMATS: ReadonlyMap<string, 'png' | 'jpeg'> = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpeg'],
  ['image/gif', 'png'],
  ['image/webp', 'png'],
]);

export interface ViewedPicture {
  name: string;
  sha256: string;
  width: number;
  height: number;
}

export interface PreparedPicture extends PictureSize {
  buffer: Buffer;
  /** The small copy, in the same format, if one was asked for and could be made. */
  preview?: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  /** Size, type and frames of the picture as it was found. */
  source: PictureSize & { bytes: number; mimeType: string; pages: number };
}

export interface PrepareOptions {
  /** Longest side of the copy, in pixels. */
  longest: number;
  /** Also makes the small copy. */
  preview?: boolean;
}

export type PictureProblem = 'not_a_picture' | 'damaged' | 'unavailable';

export type PreparedPictureResult =
  | { ok: true; value: PreparedPicture }
  | { ok: false; error: { code: PictureProblem } };

function refuse(code: PictureProblem): PreparedPictureResult {
  return { ok: false, error: { code } };
}

/** Whether the picture can go to every provider and into the chat without being encoded anew. */
function isPlain(type: string, facts: PictureFacts, longest: number): boolean {
  return (
    type === `image/${facts.format}` &&
    (facts.format === 'png' || facts.format === 'jpeg') &&
    facts.orientation === 1 &&
    facts.pages === 1 &&
    Math.max(facts.width, facts.height) <= longest
  );
}

/** Turns it upright, fits it into the box and keeps it under `MAX_COPY_BYTES`. */
async function shrink(input: Buffer, format: 'png' | 'jpeg', longest: number) {
  const pass: PicturePass = {
    upright: true,
    fit: { to: 'box', width: longest, height: longest },
  };
  const asJpeg: PicturePass = { ...pass, opaque: true, format: 'jpeg', quality: JPEG_QUALITY };
  let copy = await changePicture(input, [format === 'jpeg' ? asJpeg : { ...pass, format }]);
  if (copy.buffer.length > MAX_COPY_BYTES && format === 'png') {
    copy = await changePicture(input, [asJpeg]);
  }
  return copy.buffer.length > MAX_COPY_BYTES
    ? verifyPicture(copy.buffer, { maxBytes: MAX_COPY_BYTES })
    : copy;
}

/** A picture without its small copy is still worth showing. */
async function makePreview(copy: Buffer, format: 'png' | 'jpeg'): Promise<Buffer | undefined> {
  try {
    const fit = { to: 'box', width: PREVIEW_SIZE, height: PREVIEW_SIZE } as const;
    return (await changePicture(copy, [{ fit, format }])).buffer;
  } catch (error) {
    logger.warn('[preparePicture] Making a small copy failed', getSafeErrorMetadata(error));
    return undefined;
  }
}

async function prepare(
  input: Buffer,
  { longest, preview }: PrepareOptions,
): Promise<PreparedPictureResult> {
  const type = sniffImageMimeType(input);
  const format = type && COPY_FORMATS.get(type);
  if (!type || !format) {
    return refuse('not_a_picture');
  }
  try {
    const facts = await inspectPicture(input);
    /* A copy carries no metadata. What is encoded anew has none, the rest is copied without it. */
    const plain = isPlain(type, facts, longest) ? stripMetadata(input, format) : null;
    const copy =
      plain && plain.length <= MAX_COPY_BYTES
        ? await verifyPicture(plain)
        : await shrink(input, format, longest);
    if (!copy) {
      return refuse('damaged');
    }
    const kept = copy.facts.format === 'jpeg' ? 'jpeg' : 'png';
    return {
      ok: true,
      value: {
        buffer: copy.buffer,
        mimeType: `image/${kept}`,
        ...(preview && { preview: await makePreview(copy.buffer, kept) }),
        width: copy.facts.width,
        height: copy.facts.height,
        source: { ...facts.upright, bytes: input.length, mimeType: type, pages: facts.pages },
      },
    };
  } catch (error) {
    if (error instanceof PictureServiceError) {
      return refuse('unavailable');
    }
    if (error instanceof InvalidImageError || isImageDecodeError(error)) {
      return refuse('damaged');
    }
    logger.error('[preparePicture] Preparing a picture failed', getSafeErrorMetadata(error));
    return refuse('unavailable');
  }
}

/**
 * Makes the one copy of a picture that both the model and the chat get. Its type is read from its
 * bytes, never from a file name. An animation is shown by its first picture. A run that was stopped
 * does not wait for work on a picture that nobody will see.
 */
export async function preparePicture(
  input: Buffer,
  options: PrepareOptions,
  signal?: AbortSignal,
): Promise<PreparedPictureResult> {
  if (!signal) {
    return prepare(input, options);
  }
  signal.throwIfAborted();
  let stop = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([prepare(input, options), stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** What the model is told when it cannot be shown a picture. */
export function describePictureProblem(filePath: string, code: PictureProblem): string {
  switch (code) {
    case 'not_a_picture':
      return `"${filePath}" is not a PNG, JPEG, GIF or WebP picture.`;
    case 'damaged':
      return `The picture "${filePath}" is incomplete, damaged or has too many pixels. If a command is still writing it, read it again once that command has finished.`;
    case 'unavailable':
      return `The picture "${filePath}" could not be prepared for viewing right now. Read it again later.`;
  }
}

/** The line of text that stays with the model after the picture itself has left its context. */
function describe(filePath: string, { source, width, height }: PreparedPicture): string {
  const line = `Image: ${filePath} (${source.bytes} bytes, ${source.mimeType}, ${source.width}x${source.height})`;
  const notes = [
    source.width === width ? '' : `scaled to ${width}x${height}`,
    source.pages > 1 ? `first of ${source.pages} pictures of an animation` : '',
  ].filter(Boolean);
  return notes.length ? `${line}. Shown: ${notes.join(', ')}.` : line;
}

/** For the model only. The chat shows the first line, which `describe` makes. */
const KEPT_LINE =
  'This picture is shown in full first; later a small copy or only this text may stay here in its place. What you said about it came from the full picture. Read the file again only to look once more.';

const imageBlock = (buffer: Buffer, mimeType: PreparedPicture['mimeType']) => ({
  type: 'image_url',
  image_url: { url: `data:${mimeType};base64,${buffer.toString('base64')}` },
});

/**
 * What `read_file` returns for a picture: the line, the picture for the model, a copy for the
 * chat. With `keep` the model goes on seeing it, as far as `resolveKeptPictures` allows.
 */
export function buildPictureResult(
  filePath: string,
  picture: PreparedPicture,
  keep = false,
): { content: string; artifact: Record<string, unknown> } {
  const { buffer, preview, mimeType, width, height } = picture;
  const viewed: ViewedPicture = {
    name: sanitizeFilename(
      `${path.posix.parse(filePath).name}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
    ),
    sha256: createHash('sha256').update(buffer).digest('hex'),
    width,
    height,
  };
  return {
    content: keep ? `${describe(filePath, picture)}\n${KEPT_LINE}` : describe(filePath, picture),
    artifact: {
      [MODEL_ONLY_ARTIFACT_KEY]: true,
      [VIEWED_PICTURE_ARTIFACT_KEY]: viewed,
      content: [imageBlock(buffer, mimeType)],
      ...(keep && { keep: preview ? { preview: [imageBlock(preview, mimeType)] } : {} }),
    },
  };
}
