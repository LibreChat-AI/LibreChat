import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { FileContext } from 'librechat-data-provider';
import type { TImageWatermarkConfig } from 'librechat-data-provider';
import type { ResizeOptions } from 'sharp';
import type { Artifacts, FormattedContent } from '~/mcp/types';
import type { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import type { RemoteFileDownloader } from '~/storage/url';
import {
  applyImageWatermark,
  shouldWatermarkImageTool,
  supportsExifOutputFormat,
} from './watermark';
import { createRemoteFileDownloader } from '~/storage/url';
import { isModelOnlyArtifact } from '~/agents/tools';
import { getProxyUrlForUrl } from '~/utils/proxy';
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
  const { format } = await sharp(input).metadata();
  if (format !== 'png' && format !== 'jpeg' && format !== 'webp' && format !== 'gif') {
    throw new Error('Unsupported generated image format');
  }
  const modelImage = await resizeImageToFit(input, MAX_IMAGE_BYTES);
  if (modelImage.length > MAX_IMAGE_BYTES) {
    throw new Error('Generated image exceeds the model image limit');
  }
  const content: FormattedContent[] = [
    {
      type: 'image_url',
      image_url: { url: `data:image/${format};base64,${modelImage.toString('base64')}` },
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
        image_url: { url: `data:image/${format};base64,${input.toString('base64')}` },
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

const KEEP_ORIGINAL_WATERMARK_CONFLICT_MESSAGE =
  'fileConfig.imageGeneration.keepOriginal cannot be enabled together with watermark.enabled because watermarking re-encodes the image and drops signed provenance metadata (such as C2PA).';

function assertNoKeepOriginalWatermarkConflict(setting?: ImageGenerationSetting): void {
  if (
    setting &&
    typeof setting === 'object' &&
    setting.keepOriginal === true &&
    setting.watermark?.enabled === true
  ) {
    throw new Error(KEEP_ORIGINAL_WATERMARK_CONFLICT_MESSAGE);
  }
}

/**
 * Splits `fileConfig.imageGeneration` (and any explicit `resolution` override) into whether
 * generated images are stored unchanged, the resize resolution, and watermark settings.
 * Rejects conflicting `keepOriginal: true` + `watermark.enabled: true` on either the configured
 * setting or the effective combined output, and falls back to `'high'` when no size is set.
 */
export function resolveImageGenerationOutput(
  setting?: ImageGenerationSetting,
  configuredSetting?: ImageGenerationSetting,
): {
  keepOriginal: boolean;
  resolution: ImageGenerationResolution;
  watermark?: TImageWatermarkConfig;
} {
  assertNoKeepOriginalWatermarkConflict(configuredSetting);
  assertNoKeepOriginalWatermarkConflict(setting);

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
  const effectiveKeepOriginal = keepOriginal === true;

  if (effectiveKeepOriginal && effectiveWatermark?.enabled === true) {
    throw new Error(KEEP_ORIGINAL_WATERMARK_CONFLICT_MESSAGE);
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
    keepOriginal: effectiveKeepOriginal,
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
 * Prepares a generated image buffer for storage: keeps supported raster formats byte-for-byte
 * when `keepOriginal` is enabled, otherwise resizes and optionally burns a visible watermark pill
 * for eligible image-generation tools.
 */
export async function prepareGeneratedImage(
  inputBuffer: Buffer,
  options: {
    setting?: ImageGenerationSetting;
    configuredSetting?: ImageGenerationSetting;
    endpoint?: string;
    toolName?: string;
    resize: (
      buffer: Buffer,
      resolution: ImageGenerationResolution,
      endpoint?: string,
      resizeOptions?: ResizeImageOptions,
    ) => Promise<PreparedImageBuffer>;
  },
): Promise<PreparedImageBuffer> {
  const output = resolveImageGenerationOutput(options.setting, options.configuredSetting);
  const watermarkActive = shouldWatermarkImageTool(options.toolName, output.watermark);

  if (output.keepOriginal) {
    const described = await describeImageBuffer(inputBuffer);
    if (described) {
      return described;
    }
  }

  const resized = await options.resize(
    inputBuffer,
    output.resolution,
    options.endpoint,
    watermarkActive ? { keepExif: true } : undefined,
  );

  if (!watermarkActive) {
    return resized;
  }

  return applyImageWatermark(resized.buffer, output.watermark);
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
): Promise<PreparedImageBuffer | null> {
  const output = resolveImageGenerationOutput(options.setting);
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

/**
 * Whether a direct URL-based image tool (such as legacy non-agent Flux) must buffer and
 * watermark its downloaded bytes instead of streaming the provider URL straight to storage.
 * Also enforces the `keepOriginal: true` + `watermark.enabled: true` conflict check.
 */
export function shouldBufferGeneratedImageUrl(
  setting?: ImageGenerationSetting,
  toolName?: string,
): boolean {
  const output = resolveImageGenerationOutput(setting);
  return shouldWatermarkImageTool(toolName, output.watermark);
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

/**
 * Builds the minimal request context needed by `uploadImageBuffer` for legacy non-agent tools
 * that avoid retaining the full Express `req` object.
 */
export function buildDirectImageUploadRequest(options: {
  retentionRequest?: {
    fileRetentionSource?: unknown;
    user?: { id?: string; tenantId?: string };
    body?: { conversationId?: string; isTemporary?: unknown };
    config?: { interfaceConfig?: unknown; paths?: unknown };
  };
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

let defaultRemoteFiles: RemoteFileDownloader | undefined;

/** Built on first use so importing this module does not touch undici. */
function getDefaultRemoteFiles(): RemoteFileDownloader {
  defaultRemoteFiles ??= createRemoteFileDownloader({ resolveProxy: getProxyUrlForUrl });
  return defaultRemoteFiles;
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
  retentionRequest?: {
    fileRetentionSource?: unknown;
    user?: { id?: string; tenantId?: string };
    body?: { conversationId?: string; isTemporary?: unknown };
    config?: { interfaceConfig?: unknown; paths?: unknown };
  };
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
 * Saves a direct non-agent URL-based generated image (such as Flux): streams via `processFileURL`
 * when watermarking does not apply, or downloads through the bounded remote-file reader and
 * delegates to `uploadImageBuffer` so the buffer is watermarked before storage.
 */
export async function saveDirectGeneratedImage<TResult = unknown>(
  options: DirectGeneratedImageOptions<TResult>,
): Promise<TResult> {
  if (shouldBufferGeneratedImageUrl(options.imageGeneration, options.toolName)) {
    if (!options.uploadImageBuffer) {
      throw new Error('Watermarking direct generated image output requires uploadImageBuffer.');
    }
    const readBuffer = options.readRemoteFileBuffer ?? getDefaultRemoteFiles().readRemoteFileBuffer;
    const buffer = await readBuffer(options.imageUrl);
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
 * Applies watermarking to buffered image uploads when `context` is `FileContext.image_generation`
 * and watermarking is enabled for `toolName`; leaves non-generated uploads untouched.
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
  const watermarked = await maybeWatermarkGeneratedImage(image.buffer, {
    setting: options.setting,
    toolName: options.toolName,
  });
  if (!watermarked) {
    return image;
  }
  return {
    buffer: watermarked.buffer,
    width: watermarked.width,
    height: watermarked.height,
    bytes: watermarked.bytes,
    type: watermarked.type ?? image.type,
  };
}

/**
 * Writes a legacy Stable Diffusion generated image to disk, applying the configured watermark
 * first when enabled and publishing via a sibling temp file so interrupted writes leave no partial
 * public image.
 */
export async function writeGeneratedImageFile(options: {
  buffer: Buffer;
  filepath: string;
  setting?: ImageGenerationSetting;
  toolName?: string;
}): Promise<void> {
  const watermarked = await maybeWatermarkGeneratedImage(options.buffer, {
    setting: options.setting,
    toolName: options.toolName,
  });
  const outputBuffer = watermarked ? watermarked.buffer : options.buffer;
  const tempPath = `${options.filepath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, outputBuffer);
    await fs.rename(tempPath, options.filepath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}
