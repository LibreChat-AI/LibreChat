import { EToolResources, isSvgMimeType } from 'librechat-data-provider';
import type { Metadata } from 'sharp';

/**
 * Media types for the image formats sharp encodes. `heif` covers both AVIF and HEIC, which share
 * a container and are told apart by the compression inside it, so that entry is resolved
 * separately rather than being keyed on the format name alone.
 */
const SHARP_FORMAT_MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  gif: 'image/gif',
  jp2: 'image/jp2',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  jxl: 'image/jxl',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
};

export type EncodedImageMetadata = Pick<Metadata, 'format' | 'compression'>;

/**
 * Resolves the media type of an encoded image from what sharp read back out of it.
 *
 * Sharp re-encodes whatever it resizes, and the format that comes out need not be the one that
 * went in — an SVG is rasterized to PNG. Recording a caller's declared type against re-encoded
 * bytes leaves a file whose `type` misdescribes its own contents, and that type is later handed
 * to providers verbatim as `media_type`/`mimeType`, so it has to describe the bytes on disk.
 *
 * Returns `undefined` when the bytes cannot be named confidently — a format with no media type of
 * its own, or a heif container whose compression sharp did not report — leaving the caller to fall
 * back to what it already knows. Naming one of those anyway would be the guess this exists to stop.
 */
export function resolveImageMimeType(metadata: EncodedImageMetadata): string | undefined {
  const { format } = metadata;
  if (!format) {
    return undefined;
  }
  if (format === 'heif') {
    if (metadata.compression === 'av1') {
      return 'image/avif';
    }
    return metadata.compression === 'hevc' ? 'image/heic' : undefined;
  }
  return SHARP_FORMAT_MIME_TYPES[format];
}

const ISO_BMFF_BRAND_MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  avis: 'image/avif',
  heic: 'image/heic',
  heim: 'image/heic',
  heis: 'image/heic',
  heix: 'image/heic',
  hevc: 'image/heic',
  hevx: 'image/heic',
};

/** Reads image signatures without decoding; unknown bytes retain the caller's stored type. */
export function sniffImageMimeType(buffer: Buffer): string | undefined {
  if (buffer.length < 12) {
    return undefined;
  }
  if (buffer.readUInt32BE(0) === 0x89504e47 && buffer.readUInt32BE(4) === 0x0d0a1a0a) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  const leading = buffer.toString('latin1', 0, 12);
  if (leading.startsWith('GIF87a') || leading.startsWith('GIF89a')) {
    return 'image/gif';
  }
  if (leading.startsWith('RIFF') && leading.slice(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (leading.slice(4, 8) === 'ftyp') {
    const majorType = ISO_BMFF_BRAND_MIME_TYPES[leading.slice(8, 12)];
    if (majorType) {
      return majorType;
    }
    // Generic HEIF brands (mif1/msf1) do not identify a codec. Check compatible brands.
    const boxSize = buffer.readUInt32BE(0);
    if (boxSize < 16 || boxSize > buffer.length) {
      return undefined;
    }
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
      const mediaType = ISO_BMFF_BRAND_MIME_TYPES[buffer.toString('latin1', offset, offset + 4)];
      if (mediaType) {
        return mediaType;
      }
    }
    return undefined;
  }
  if (leading.startsWith('II\x2a\x00') || leading.startsWith('MM\x00\x2a')) {
    return 'image/tiff';
  }
  return undefined;
}

/**
 * Raster image types that storage may record and serve for an object. Anything else keeps the
 * storage default (`application/octet-stream`): serving an uploader-reported `text/html` or
 * `image/svg+xml` as such would let the browser render it as an active document from the
 * storage origin, while a raster type is only ever displayed as an image.
 */
const INLINE_IMAGE_TYPES: ReadonlyMap<string, string> = new Map([
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['gif', 'image/gif'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
]);

const inlineImageTypes = new Set(INLINE_IMAGE_TYPES.values());

/**
 * Resolves the content type to store a file with: the reported type when it is a raster image
 * type, otherwise the raster type named by the file's extension, otherwise `undefined`.
 */
export function getInlineImageType(fileName: string, reported?: string | null): string | undefined {
  const type = reported?.split(';')[0].trim().toLowerCase();
  if (type && inlineImageTypes.has(type)) {
    return type;
  }
  const dot = fileName.lastIndexOf('.');
  if (dot === -1) {
    return undefined;
  }
  return INLINE_IMAGE_TYPES.get(fileName.slice(dot + 1).toLowerCase());
}

/**
 * Whether an SVG upload should keep its original bytes instead of being rasterized.
 * Only an explicit code-interpreter choice skips conversion: an inferred destination is
 * re-routed per turn and may still reach a vision provider, which cannot read SVG.
 */
export function shouldStoreOriginalSvg(
  mimeType?: string | null,
  toolResource?: string | null,
): boolean {
  return toolResource === EToolResources.execute_code && isSvgMimeType(mimeType);
}

/**
 * Whether an agent upload should go through the raster image conversion pipeline.
 * Explicit code-interpreter SVGs bypass conversion so the sandbox receives the original `.svg`.
 */
export function shouldConvertAgentUploadImage(
  mimeType?: string | null,
  toolResource?: string | null,
): boolean {
  return Boolean(mimeType?.startsWith('image')) && !shouldStoreOriginalSvg(mimeType, toolResource);
}

/**
 * Storage base folder for an agent upload. Unconverted SVGs stay under `uploads` rather
 * than `images` so object stores and CDNs never place active SVG documents on an inline image path.
 */
export function resolveAgentUploadBasePath(
  inferredMimeType?: string | null,
  mimeType?: string | null,
  toolResource?: string | null,
): 'images' | 'uploads' {
  if (shouldStoreOriginalSvg(mimeType, toolResource)) {
    return 'uploads';
  }
  return inferredMimeType?.startsWith('image') ? 'images' : 'uploads';
}

const MARKDOWN_MIME_TYPES = new Set([
  'text/markdown',
  'text/x-markdown',
  'text/md',
  'application/markdown',
  'application/x-markdown',
]);

const MARKDOWN_EXTENSIONS_RE = /\.(md|markdown|mdown|mkdn|mkd|mdwn)$/i;

function normalizeMimeType(mimetype: string): string {
  if (!mimetype) {
    return '';
  }
  const semi = mimetype.indexOf(';');
  const base = semi === -1 ? mimetype : mimetype.slice(0, semi);
  return base.trim().toLowerCase();
}

export function isMarkdownFile(file: { mimetype?: string; originalname?: string }): boolean {
  if (MARKDOWN_MIME_TYPES.has(normalizeMimeType(file.mimetype ?? ''))) {
    return true;
  }
  return MARKDOWN_EXTENSIONS_RE.test(file.originalname ?? '');
}
