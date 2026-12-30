import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, FileContext } from 'librechat-data-provider';
import type { TImageCredentialsConfig, TImageWatermarkConfig } from 'librechat-data-provider';
import type { Metadata, ResizeOptions } from 'sharp';
import type { WatermarkedImageBuffer, WatermarkLabel } from './watermark';
import type { Artifacts, FormattedContent } from '~/mcp/types';
import type { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import type { RemoteFileDownloader } from '~/storage/url';
import type { ProviderImage } from './credentials';
import {
  applyImageWatermark,
  isMcpImageToolName,
  shouldWatermarkImageTool,
  supportsExifOutputFormat,
} from './watermark';
import { shouldSignImageTool, signImage, warnUnsigned } from './credentials';
import { isModelOnlyArtifact } from '~/agents/tools';
import { resolveImageMimeType } from './mime';

/**
 * Downscales an image buffer until its encoded size fits within `maxBytes`,
 * preserving the original aspect ratio and image format.
 *
 * Encoded size scales roughly with pixel area, so each pass targets the square
 * root of the size ratio (with a safety margin) and re-encodes from the source
 * buffer to avoid cumulative quality loss. The input is returned unchanged when
 * it already fits, when `maxBytes` is not positive, or when the buffer cannot be
 * decoded as a raster image.
 *
 * @param inputBuffer - The source image buffer.
 * @param maxBytes - The maximum allowed encoded size, in bytes.
 * @returns A buffer that fits within `maxBytes` when achievable, otherwise the
 *   smallest buffer produced.
 */
export async function resizeImageToFit(inputBuffer: Buffer, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0 || inputBuffer.length <= maxBytes) {
    return inputBuffer;
  }

  let width: number | undefined;
  let height: number | undefined;
  try {
    ({ width, height } = await sharp(inputBuffer).metadata());
  } catch {
    return inputBuffer;
  }

  if (!width || !height) {
    return inputBuffer;
  }

  let scale = 1;
  let output = inputBuffer;

  for (let attempt = 0; attempt < 6 && output.length > maxBytes; attempt++) {
    scale *= Math.sqrt(maxBytes / output.length) * 0.9;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    output = await sharp(inputBuffer)
      .resize({ width: targetWidth, height: targetHeight, fit: 'inside', withoutEnlargement: true })
      .toBuffer();

    if (targetWidth <= 1 && targetHeight <= 1) {
      break;
    }
  }

  return output;
}

// Bedrock accepts at most 5 MiB of base64 per image, including encoding expansion.
const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024) / 4) * 3;

/** Keep original generation bytes for storage and a bounded copy for model input. */
export async function createImageToolArtifact(input: Buffer): Promise<NonNullable<Artifacts>> {
  let described: DescribedImageBuffer | null;
  if (input.length <= MAX_IMAGE_BYTES) {
    described = await verifyImageBuffer(input);
  } else {
    const metadata = await sharp(input, { limitInputPixels: MAX_VERIFY_PIXELS })
      .metadata()
      .catch(() => null);
    const type = metadata ? resolveImageMimeType(metadata) : undefined;
    const width = metadata?.autoOrient?.width ?? metadata?.width;
    const height = metadata?.autoOrient?.height ?? metadata?.height;
    const pages = metadata?.pages ?? 1;
    if (
      !metadata ||
      !type ||
      !KEEPABLE_IMAGE_TYPES.has(type) ||
      !width ||
      !height ||
      pages < 1 ||
      pages > MAX_VERIFY_FRAMES ||
      width * height * pages > MAX_VERIFY_PIXELS ||
      (type === 'image/gif' && !hasCompleteGifStream(input, MAX_VERIFY_FRAMES))
    ) {
      described = null;
    } else {
      if (pages > 1) {
        try {
          await sharp(input, {
            page: 1,
            pages: pages - 1,
            sequentialRead: true,
            limitInputPixels: MAX_VERIFY_PIXELS,
          }).stats();
        } catch {
          described = null;
          throw new Error('Unsupported generated image format');
        }
      }
      described = { buffer: input, bytes: input.length, width, height, type };
    }
  }
  if (!described) {
    throw new Error('Unsupported generated image format');
  }
  const modelImage = await resizeImageToFit(input, MAX_IMAGE_BYTES);
  if (modelImage.length > MAX_IMAGE_BYTES) {
    throw new Error('Generated image exceeds the model image limit');
  }
  const content: FormattedContent[] = [
    {
      type: 'image_url',
      image_url: { url: `data:${described.type};base64,${modelImage.toString('base64')}` },
    },
  ];
  if (modelImage === input) {
    return { content };
  }
  return {
    content,
    imageAttachments: [
      {
        type: 'image_url',
        image_url: { url: `data:${described.type};base64,${input.toString('base64')}` },
      },
    ],
  };
}

/** Existing storage policy applies to originals, including configured resolution. */
export function getImageAttachmentContent(
  artifact: NonNullable<Artifacts> & { [MODEL_ONLY_ARTIFACT_KEY]?: boolean },
): FormattedContent[] {
  if (isModelOnlyArtifact(artifact)) {
    return [];
  }
  return artifact.imageAttachments ?? artifact.content ?? [];
}

/** Raster formats every browser shows as they are, so they can be stored without re-encoding. */
const KEEPABLE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export type ImageGenerationResolution = 'low' | 'high' | { percentage?: number; px?: number };

export type ImageGenerationSetting =
  | 'low'
  | 'high'
  | {
      percentage?: number;
      px?: number;
      keepOriginal?: boolean;
      watermark?: TImageWatermarkConfig;
      contentCredentials?: TImageCredentialsConfig;
    };

export type ResizeImageOptions = {
  keepExif?: boolean;
};

export type DescribedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width: number;
  height: number;
  type: string;
};

export type PreparedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width: number;
  height: number;
  type: string | undefined;
};

let warnedAboutWatermark = false;

/** Resolve legacy conflicts only for tools that actually apply the label. */
export function resolveImageGenerationOutput(
  setting?: ImageGenerationSetting,
  configuredSetting?: ImageGenerationSetting,
  toolName?: string,
): {
  keepOriginal: boolean;
  resolution: ImageGenerationResolution;
  watermark?: TImageWatermarkConfig;
} {
  const configuredWatermark =
    configuredSetting && typeof configuredSetting === 'object'
      ? configuredSetting.watermark
      : undefined;

  if (!setting || typeof setting !== 'object') {
    return {
      keepOriginal: false,
      resolution: setting ?? 'high',
      watermark: configuredWatermark,
    };
  }

  const { keepOriginal = false, percentage, px, watermark } = setting;
  const effectiveWatermark = watermark ?? configuredWatermark;
  const label = shouldWatermarkImageTool(toolName, effectiveWatermark);
  if (keepOriginal && label && !warnedAboutWatermark) {
    warnedAboutWatermark = true;
    logger.warn('[imageGeneration] Applying watermark instead of keepOriginal for labelled images');
  }

  const size: { percentage?: number; px?: number } = {};
  if (typeof percentage === 'number') {
    size.percentage = percentage;
  }
  if (typeof px === 'number') {
    size.px = px;
  }
  const hasSize = size.percentage !== undefined || size.px !== undefined;
  return {
    keepOriginal: keepOriginal && !label,
    resolution: hasSize ? size : 'high',
    watermark: effectiveWatermark,
  };
}

/**
 * Describes an image buffer without re-encoding it, so the bytes keep everything their producer
 * embedded, such as signed C2PA Content Credentials, which any re-encode drops.
 *
 * Returns `null` when the bytes are not a PNG, JPEG, WebP or GIF (an SVG, for example) or lack
 * valid positive dimensions, so callers fall through to conversion.
 */
export async function describeImageBuffer(
  inputBuffer: Buffer,
): Promise<DescribedImageBuffer | null> {
  if (inputBuffer.length === 0) {
    return null;
  }
  const metadata = await sharp(inputBuffer).metadata();
  const type = resolveImageMimeType(metadata);
  if (!type || !KEEPABLE_IMAGE_TYPES.has(type)) {
    return null;
  }
  const width = metadata.autoOrient?.width ?? metadata.width;
  const height = metadata.autoOrient?.height ?? metadata.height;
  if (!width || !height) {
    return null;
  }
  return { buffer: inputBuffer, bytes: inputBuffer.length, width, height, type };
}

/**
 * Maximum total decoded pixels across all frames (`width * height * pages`). Matches sharp's
 * built-in `0x3fff * 0x3fff` single-frame limit so no single-frame image that worked before is
 * newly refused, while multi-frame decompression bombs stay bounded.
 */
export const MAX_VERIFY_PIXELS = 268_402_689;

/** Maximum frame count decoded for animated images (GIF/WebP/TIFF) to keep CPU and RAM bounded. */
export const MAX_VERIFY_FRAMES = 500;

/**
 * Verifies a GIF87a/89a byte stream terminates cleanly at the `0x3b` trailer with at least one
 * complete image block and at most `maxFrames` frames. libnsgif otherwise ignores truncated
 * trailing frames silently instead of failing.
 */
function hasCompleteGifStream(buffer: Buffer, maxFrames: number = MAX_VERIFY_FRAMES): boolean {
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
      if (frames > maxFrames || offset + 9 > buffer.length) {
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

/**
 * Validates a provider image buffer by checking its header and decoding every frame once before a
 * tool reports success. Returns `null` for unsupported formats, truncated/corrupt payloads, or
 * inputs exceeding `MAX_VERIFY_PIXELS` / `MAX_VERIFY_FRAMES`. When `targetFormat` is omitted or
 * already matches, only keepable raster formats pass and pixels decode via `stats()` with no
 * re-encode so original bytes stay intact; when `targetFormat` differs, any format sharp can
 * decode (including AVIF and TIFF) converts in a single decode-and-encode pass.
 */
export async function verifyImageBuffer(
  inputBuffer: Buffer,
  options?: { targetFormat?: string },
): Promise<DescribedImageBuffer | null> {
  if (inputBuffer.length === 0) {
    return null;
  }
  let metadata: Metadata;
  try {
    metadata = await sharp(inputBuffer, { limitInputPixels: MAX_VERIFY_PIXELS }).metadata();
  } catch {
    return null;
  }
  const width = metadata.autoOrient?.width ?? metadata.width;
  const height = metadata.autoOrient?.height ?? metadata.height;
  const pages = metadata.pages ?? 1;
  if (
    !width ||
    !height ||
    pages < 1 ||
    pages > MAX_VERIFY_FRAMES ||
    width * height * pages > MAX_VERIFY_PIXELS
  ) {
    return null;
  }

  const rawFormat = metadata.format?.toLowerCase();
  const currentFormat = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
  if (currentFormat === 'gif' && !hasCompleteGifStream(inputBuffer, MAX_VERIFY_FRAMES)) {
    return null;
  }

  const rawTarget = options?.targetFormat?.trim().toLowerCase();
  const targetFormat = rawTarget === 'jpg' ? 'jpeg' : rawTarget;

  if (targetFormat && targetFormat !== currentFormat) {
    if (
      targetFormat !== 'png' &&
      targetFormat !== 'jpeg' &&
      targetFormat !== 'webp' &&
      targetFormat !== 'gif'
    ) {
      return null;
    }
    const animatedTarget = targetFormat === 'webp' || targetFormat === 'gif';
    try {
      const { data, info } = await sharp(inputBuffer, {
        animated: pages > 1 && animatedTarget,
        sequentialRead: true,
        limitInputPixels: MAX_VERIFY_PIXELS,
      })
        .toFormat(targetFormat)
        .toBuffer({ resolveWithObject: true });
      if (pages > 1 && !animatedTarget) {
        await sharp(inputBuffer, {
          page: 1,
          pages: pages - 1,
          sequentialRead: true,
          limitInputPixels: MAX_VERIFY_PIXELS,
        }).stats();
      }
      return {
        buffer: data,
        bytes: data.length,
        width: info.width,
        height: info.height,
        type: `image/${targetFormat}`,
      };
    } catch {
      return null;
    }
  }

  const type = resolveImageMimeType(metadata);
  if (!type || !KEEPABLE_IMAGE_TYPES.has(type)) {
    return null;
  }
  try {
    await sharp(inputBuffer, {
      animated: pages > 1,
      sequentialRead: true,
      limitInputPixels: MAX_VERIFY_PIXELS,
    }).stats();
  } catch {
    return null;
  }
  return { buffer: inputBuffer, bytes: inputBuffer.length, width, height, type };
}

export interface VerifiedBase64Image extends DescribedImageBuffer {
  /** Decoded provider bytes before any `targetFormat` conversion. */
  source: Buffer;
  /** Data URL of `buffer` ready for `image_url.url`. */
  dataUrl: string;
}

/**
 * Decodes a provider's base64 image string (with or without a `data:` prefix) and verifies it
 * through `verifyImageBuffer`. Returns `null` when the input is missing, empty, not a string, or
 * fails decoding or verification.
 */
export async function verifyBase64Image(
  input: unknown,
  options?: { targetFormat?: string },
): Promise<VerifiedBase64Image | null> {
  if (typeof input !== 'string') {
    return null;
  }
  const trimmed = input.trim();
  const comma = trimmed.indexOf(',');
  const raw = comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  if (!raw) {
    return null;
  }
  let source: Buffer;
  try {
    source = Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
  const verified = await verifyImageBuffer(source, options).catch(() => null);
  if (!verified) {
    return null;
  }
  return {
    ...verified,
    source,
    dataUrl: `data:${verified.type};base64,${verified.buffer.toString('base64')}`,
  };
}

/** Like `describeImageBuffer`, for bytes that may turn out not to be an image. */
async function describeOrKeep(
  buffer: Buffer,
): Promise<{ buffer: Buffer; type?: string; width?: number; height?: number }> {
  return (await describeImageBuffer(buffer).catch(() => null)) ?? { buffer };
}

/** Last step before storage: signs the finished image, or returns it as it is. */
async function withCredentials<T extends { buffer: Buffer; bytes?: number }>(
  image: T,
  options: {
    original: Buffer;
    provider?: ProviderImage;
    parent?: Buffer;
    label?: WatermarkLabel;
    unchanged?: boolean;
    toolName: string;
    setting?: ImageGenerationSetting;
  },
): Promise<T> {
  const { provider, parent, ...rest } = options;
  const [finished, original, source] = await Promise.all([
    describeOrKeep(image.buffer),
    describeOrKeep(provider?.buffer ?? options.original),
    parent && describeOrKeep(parent),
  ]);
  const signed = await signImage({
    ...rest,
    image: finished,
    original,
    provider,
    parent: source,
  });
  return signed ? { ...image, buffer: signed, bytes: signed.length } : image;
}

/**
 * Prepares a generated image buffer for storage: keeps supported raster formats byte-for-byte
 * when `keepOriginal` is enabled, otherwise resizes and optionally burns a visible watermark pill
 * for eligible image-generation tools and signs the result when Content Credentials are on.
 */
export async function prepareGeneratedImage(
  inputBuffer: Buffer,
  options: {
    setting?: ImageGenerationSetting;
    configuredSetting?: ImageGenerationSetting;
    endpoint?: string;
    toolName?: string;
    /** The image service's own bytes, when the tool changed them before returning. */
    provider?: ProviderImage;
    /** The picture an area edit was made from, named as the parent in the signed record. */
    parent?: Buffer;
    resize: (
      buffer: Buffer,
      resolution: ImageGenerationResolution,
      endpoint?: string,
      resizeOptions?: ResizeImageOptions,
    ) => Promise<PreparedImageBuffer>;
  },
): Promise<PreparedImageBuffer> {
  const output = resolveImageGenerationOutput(
    options.setting,
    options.configuredSetting,
    options.toolName,
  );
  const watermarkActive = shouldWatermarkImageTool(options.toolName, output.watermark);

  if (output.keepOriginal) {
    const described = await describeImageBuffer(inputBuffer);
    if (described) {
      // Built-in tools verified their originals before returning. MCP supplies raw bytes.
      if (
        options.toolName &&
        isMcpImageToolName(options.toolName) &&
        !(await verifyImageBuffer(inputBuffer))
      ) {
        throw new Error('Invalid image');
      }
      return described;
    }
  }

  const resized = await options.resize(
    inputBuffer,
    output.resolution,
    options.endpoint,
    watermarkActive ? { keepExif: true } : undefined,
  );

  const watermarked = watermarkActive
    ? await applyImageWatermark(resized.buffer, output.watermark)
    : undefined;
  const prepared = watermarked ?? resized;

  const { toolName, configuredSetting } = options;
  if (!toolName || output.keepOriginal || !shouldSignImageTool(toolName, configuredSetting)) {
    return prepared;
  }
  return withCredentials(prepared, {
    toolName,
    original: inputBuffer,
    provider: options.provider,
    parent: options.parent,
    label: watermarked?.label,
    setting: configuredSetting,
  });
}

/**
 * Applies the configured watermark pill to an already-decoded generated image buffer when enabled
 * for `toolName`. Used by legacy non-agent direct-save paths that bypass `saveBase64Image`.
 */
export async function maybeWatermarkGeneratedImage(
  inputBuffer: Buffer,
  options: {
    setting?: ImageGenerationSetting;
    toolName?: string;
  },
): Promise<WatermarkedImageBuffer | null> {
  const output = resolveImageGenerationOutput(options.setting, undefined, options.toolName);
  if (!shouldWatermarkImageTool(options.toolName, output.watermark)) {
    return null;
  }
  return applyImageWatermark(inputBuffer, output.watermark);
}

/**
 * Encodes a rotated and resized image buffer, preserving plain EXIF metadata on supported formats
 * when `options.keepExif` is true (used when watermarking is enabled after resize).
 */
export async function encodeResizedImageBuffer(
  inputBuffer: Buffer,
  resizeOptions: ResizeOptions,
  options?: ResizeImageOptions,
): Promise<PreparedImageBuffer> {
  let pipeline = sharp(inputBuffer).rotate().resize(resizeOptions);
  if (options?.keepExif) {
    const inputMeta = await sharp(inputBuffer).metadata();
    if (supportsExifOutputFormat(inputMeta.format)) {
      pipeline = pipeline.keepExif();
    }
  }
  const resizedBuffer = await pipeline.toBuffer();
  const resizedMetadata = await sharp(resizedBuffer).metadata();
  return {
    buffer: resizedBuffer,
    bytes: resizedMetadata.size ?? resizedBuffer.length,
    width: resizedMetadata.width ?? 0,
    height: resizedMetadata.height ?? 0,
    type: resolveImageMimeType(resizedMetadata),
  };
}

type ImageSize = { width: number; height: number };

/** The size of an image as people see it, with its EXIF rotation applied. */
export async function readImageSize(buffer: Buffer): Promise<ImageSize> {
  const { width, height, autoOrient } = await sharp(buffer).metadata();
  return { width: autoOrient?.width ?? width, height: autoOrient?.height ?? height };
}

/** Fits an image's own proportions into a short side of 768 and a long side of `longest`. */
function fitHigh({ width, height }: ImageSize, longest: number): ImageSize {
  const isPortrait = width < height;
  const [short, long] = isPortrait ? [width, height] : [height, width];
  let shortSide = Math.min(short, 768);
  let longSide = Math.round((long / short) * shortSide);
  if (longSide > longest) {
    longSide = longest;
    /* A very long image would otherwise round to no width at all, which sharp refuses. */
    shortSide = Math.max(1, Math.round((short / long) * longSide));
  }
  return isPortrait
    ? { width: shortSide, height: longSide }
    : { width: longSide, height: shortSide };
}

/** The box that `resolution` allows, measured on the upright image, because resizing turns first. */
async function resolveResizeBox(
  buffer: Buffer,
  resolution: ImageGenerationResolution,
  endpoint?: string,
): Promise<ImageSize> {
  if (resolution === 'low') {
    return { width: 512, height: 512 };
  }
  if (resolution === 'high') {
    const longest = endpoint === EModelEndpoint.anthropic ? 1568 : 2000;
    return fitHigh(await readImageSize(buffer), longest);
  }
  const { percentage, px } = resolution ?? {};
  if (typeof percentage === 'number') {
    const { width, height } = await readImageSize(buffer);
    const scale = percentage / 100;
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  }
  if (typeof px === 'number') {
    const { width, height } = await readImageSize(buffer);
    return { width: Math.min(width, px), height: Math.min(height, px) };
  }
  throw new Error('Invalid resolution parameter');
}

/**
 * Turns an image upright and fits it into the size that `resolution` allows, never enlarging it.
 *
 * @param resolution - `low` for at most 512 by 512, `high` for a short side of at most 768 and a
 *   long side of at most 2000 (1568 for Anthropic), or a percentage or a pixel limit for both sides.
 */
export async function resizeImageBuffer(
  inputBuffer: Buffer,
  resolution: ImageGenerationResolution,
  endpoint?: string,
  options?: ResizeImageOptions,
): Promise<PreparedImageBuffer> {
  const box = await resolveResizeBox(inputBuffer, resolution, endpoint);
  return encodeResizedImageBuffer(
    inputBuffer,
    { ...box, fit: 'inside', withoutEnlargement: true },
    options,
  );
}

/**
 * Whether a direct URL-based image tool (such as legacy non-agent Flux) must buffer and
 * watermark or sign its downloaded bytes instead of streaming the provider URL straight to storage.
 */
export function shouldBufferGeneratedImageUrl(
  setting?: ImageGenerationSetting,
  toolName?: string,
): boolean {
  const output = resolveImageGenerationOutput(setting, undefined, toolName);
  return (
    shouldWatermarkImageTool(toolName, output.watermark) || shouldSignImageTool(toolName, setting)
  );
}

export type DirectImageUploadRequest = {
  fileRetentionSource?: unknown;
  user: { id?: string; tenantId?: string };
  body?: { conversationId?: string; isTemporary?: unknown };
  config: {
    interfaceConfig?: unknown;
    paths?: unknown;
    fileStrategy?: string;
    fileStrategies?: Record<string, string>;
    fileConfig: {
      imageGeneration?: ImageGenerationSetting;
    };
  };
};

type ImageRetentionRequest = {
  fileRetentionSource?: unknown;
  user?: { id?: string; tenantId?: string };
  body?: { conversationId?: string; isTemporary?: unknown };
  config?: { interfaceConfig?: unknown; paths?: unknown };
};

/**
 * Builds the minimal request context needed by `uploadImageBuffer` for legacy non-agent tools
 * that avoid retaining the full Express `req` object.
 */
export function buildDirectImageUploadRequest(options: {
  retentionRequest?: ImageRetentionRequest;
  userId?: string;
  tenantId?: string;
  fileStrategy?: string;
  fileStrategies?: Record<string, string>;
  imageGeneration?: ImageGenerationSetting;
}): DirectImageUploadRequest {
  return {
    ...options.retentionRequest,
    user: {
      id: options.retentionRequest?.user?.id ?? options.userId,
      tenantId: options.retentionRequest?.user?.tenantId ?? options.tenantId,
    },
    config: {
      ...options.retentionRequest?.config,
      fileStrategy: options.fileStrategy,
      ...(options.fileStrategies ? { fileStrategies: options.fileStrategies } : {}),
      fileConfig: {
        imageGeneration: options.imageGeneration,
      },
    },
  };
}

export type DirectGeneratedImageOptions<TResult = unknown> = {
  imageUrl: string;
  imageName: string;
  toolName: string;
  userId?: string;
  tenantId?: string;
  fileStrategy?: string;
  fileStrategies?: Record<string, string>;
  imageGeneration?: ImageGenerationSetting;
  retentionRequest?: ImageRetentionRequest;
  /** Guarded bounded remote reader (enforces timeout, byte cap, redirects, and SSRF checks). */
  readRemoteFileBuffer?: RemoteFileDownloader['readRemoteFileBuffer'];
  processFileURL: (params: {
    fileStrategy?: string;
    userId?: string;
    URL: string;
    fileName: string;
    basePath: string;
    context: FileContext;
    tenantId?: string;
    req?: unknown;
  }) => Promise<TResult>;
  uploadImageBuffer?: (params: {
    req: DirectImageUploadRequest;
    context: FileContext;
    resize: boolean;
    toolName: string;
    metadata: {
      buffer: Buffer;
      bytes: number;
      filename: string;
      file_id: string;
    };
  }) => Promise<TResult>;
};

/**
 * Downloads a direct image that has to be changed before storage, or returns `null` to stream it
 * as it is. A label is required once configured, so failing to download then fails the save;
 * Content Credentials alone are not worth losing the image for.
 */
async function readDirectImage<TResult>(
  options: DirectGeneratedImageOptions<TResult>,
): Promise<Buffer | null> {
  const { toolName, imageGeneration, readRemoteFileBuffer } = options;
  if (!shouldBufferGeneratedImageUrl(imageGeneration, toolName)) {
    return null;
  }
  const { watermark } = resolveImageGenerationOutput(imageGeneration, undefined, toolName);
  const labelled = shouldWatermarkImageTool(toolName, watermark);
  try {
    if (!options.uploadImageBuffer || !readRemoteFileBuffer) {
      throw new Error(
        'Watermarking direct generated image output requires uploadImageBuffer and readRemoteFileBuffer.',
      );
    }
    return await readRemoteFileBuffer(options.imageUrl);
  } catch (error) {
    if (labelled) {
      throw error;
    }
    warnUnsigned('original_unavailable');
    return null;
  }
}

/**
 * Saves a direct non-agent URL-based generated image (such as Flux): streams via `processFileURL`
 * when neither watermarking nor signing applies, or downloads through the caller-supplied bounded
 * remote-file reader and delegates to `uploadImageBuffer` so the buffer is changed before storage.
 */
export async function saveDirectGeneratedImage<TResult = unknown>(
  options: DirectGeneratedImageOptions<TResult>,
): Promise<TResult> {
  const buffer = await readDirectImage(options);
  if (buffer && options.uploadImageBuffer) {
    return options.uploadImageBuffer({
      req: buildDirectImageUploadRequest({
        retentionRequest: options.retentionRequest,
        userId: options.userId,
        tenantId: options.tenantId,
        fileStrategy: options.fileStrategy,
        fileStrategies: options.fileStrategies,
        imageGeneration: options.imageGeneration,
      }),
      context: FileContext.image_generation,
      resize: false,
      toolName: options.toolName,
      metadata: {
        buffer,
        bytes: buffer.length,
        filename: options.imageName,
        file_id: randomUUID(),
      },
    });
  }

  return options.processFileURL({
    fileStrategy: options.fileStrategy,
    userId: options.userId,
    URL: options.imageUrl,
    fileName: options.imageName,
    basePath: 'images',
    context: FileContext.image_generation,
    tenantId: options.tenantId,
    req: options.retentionRequest,
  });
}

/**
 * Applies watermarking and signing to buffered image uploads when `context` is
 * `FileContext.image_generation` and they are enabled for `toolName`; leaves non-generated
 * uploads untouched.
 */
export async function prepareUploadedImageBuffer(
  image: {
    buffer: Buffer;
    width?: number;
    height?: number;
    bytes?: number;
    type?: string;
  },
  options: {
    context?: string;
    setting?: ImageGenerationSetting;
    toolName?: string;
    /** The buffer was already re-encoded, so it is not what the tool returned. */
    resized?: boolean;
  },
): Promise<{
  buffer: Buffer;
  width?: number;
  height?: number;
  bytes?: number;
  type?: string;
}> {
  if (options.context !== FileContext.image_generation) {
    return image;
  }
  const { setting, toolName } = options;
  const watermarked = await maybeWatermarkGeneratedImage(image.buffer, { setting, toolName });
  const prepared = watermarked ? { ...watermarked, type: watermarked.type ?? image.type } : image;
  if (!toolName || !shouldSignImageTool(toolName, setting)) {
    return prepared;
  }
  /* A streamed image arrives here only to be signed, so nothing has read its size or type yet. */
  const { type, width, height } = await describeOrKeep(prepared.buffer);
  return withCredentials(
    {
      ...prepared,
      type: type ?? prepared.type,
      width: width ?? prepared.width,
      height: height ?? prepared.height,
    },
    {
      toolName,
      setting,
      original: image.buffer,
      label: watermarked?.label,
      unchanged: !watermarked && !options.resized,
    },
  );
}

/**
 * Writes a legacy Stable Diffusion generated image to disk, applying the configured watermark and
 * Content Credentials first when enabled and publishing via a sibling temp file so interrupted
 * writes leave no partial public image.
 */
export async function writeGeneratedImageFile(options: {
  buffer: Buffer;
  filepath: string;
  setting?: ImageGenerationSetting;
  toolName?: string;
}): Promise<void> {
  const { buffer: outputBuffer } = await prepareUploadedImageBuffer(
    { buffer: options.buffer },
    {
      context: FileContext.image_generation,
      setting: options.setting,
      toolName: options.toolName,
    },
  );
  const tempPath = `${options.filepath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, outputBuffer);
    await fs.rename(tempPath, options.filepath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}
