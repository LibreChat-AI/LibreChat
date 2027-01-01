import path from 'path';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { logger } from '@librechat/data-schemas';
import { FileContext } from 'librechat-data-provider';
import type { TImageCredentialsConfig, TImageWatermarkConfig } from 'librechat-data-provider';
import type { Picture, PictureFacts, PictureOptions, PictureSize, PictureFit } from './pictures';
import type { WatermarkedImageBuffer, WatermarkLabel } from './watermark';
import type { Artifacts, FormattedContent } from '~/mcp/types';
import type { ImageGenerationResolution } from './resolution';
import type { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import type { RemoteFileDownloader } from '~/storage/url';
import type { ProviderImage } from './credentials';
import {
  changePicture,
  inspectPicture,
  isKeepable,
  verifyPicture,
  withinPictureLimits,
} from './pictures';
import { applyImageWatermark, isMcpImageToolName, shouldWatermarkImageTool } from './watermark';
import { shouldSignImageTool, signImage, warnUnsigned } from './credentials';
import { InvalidImageError, PictureServiceError } from './upload/errors';
import { resolveImageMimeType, sniffImageMimeType } from './mime';
import { isModelOnlyArtifact } from '~/agents/tools';
import { fitResolution } from './resolution';

const IMAGE_DECODE_ERROR_PATTERN =
  /unsupported image format|corrupt header|corrupt|bad dimensions|premature end|bad seek|pixel limit|(?:png|jpeg|jpg|webp|gif|svg|heif|tiff|avif)load|vipsjpeg|vipspng|invalid image|input buffer/i;

/** Whether a sharp failure reflects unreadable or corrupt image bytes rather than a server fault. */
export function isImageDecodeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (/^Expected\b/i.test(error.message) || /out of memory|enomem/i.test(error.message)) {
    return false;
  }
  return IMAGE_DECODE_ERROR_PATTERN.test(error.message);
}

function rethrowImageError(error: unknown): never {
  throw isImageDecodeError(error) ? new InvalidImageError() : error;
}

// Bedrock accepts at most 5 MiB of base64 per image, including encoding expansion.
const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024) / 4) * 3;

/**
 * A generated image as its tool delivered it, for when nobody can look at it right now: it is paid
 * for already. Any other error is thrown again, and so is one about bytes that browsers cannot show.
 */
function keepDelivered(buffer: Buffer, error: unknown): VerifiedImageBuffer {
  const type = error instanceof PictureServiceError ? sniffImageMimeType(buffer) : undefined;
  if (!type || !isKeepable(type.replace('image/', ''))) {
    throw error;
  }
  logger.warn('[imageGeneration] Keeping an image as it is, because no image can be processed now');
  return { buffer, bytes: buffer.length, type };
}

/** Keep original generation bytes for storage and a bounded copy for model input. */
export async function createImageToolArtifact(input: Buffer): Promise<NonNullable<Artifacts>> {
  const image = await verifyPicture(input, { maxBytes: MAX_IMAGE_BYTES }).then(
    (picture) => picture && { ...picture, type: resolveImageMimeType(picture.facts) },
    (error) => keepDelivered(input, error),
  );
  if (!image?.type) {
    throw new Error('Unsupported generated image format');
  }
  const { buffer: modelImage, type } = image;
  const fits = modelImage.length <= MAX_IMAGE_BYTES;
  if (!fits && modelImage !== input) {
    throw new Error('Generated image exceeds the model image limit');
  }
  /* An image that nobody could make smaller is stored, but the model does not see it. */
  const content: FormattedContent[] = fits
    ? [
        {
          type: 'image_url',
          image_url: { url: `data:${type};base64,${modelImage.toString('base64')}` },
        },
      ]
    : [];
  if (fits && modelImage === input) {
    return { content };
  }
  return {
    content,
    imageAttachments: [
      {
        type: 'image_url',
        image_url: { url: `data:${type};base64,${input.toString('base64')}` },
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

export type ResizeImageOptions = PictureOptions & {
  keepExif?: boolean;
};

export type DescribedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width: number;
  height: number;
  type: string;
};

/** Without a size when nobody could look at the image. */
export type VerifiedImageBuffer = Omit<DescribedImageBuffer, 'width' | 'height'> &
  Partial<PictureSize>;

export type PreparedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width?: number;
  height?: number;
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
  return describe(inputBuffer, await inspectPicture(inputBuffer));
}

function describe(buffer: Buffer, facts: PictureFacts): DescribedImageBuffer | null {
  const type = resolveImageMimeType(facts);
  const { width, height } = facts.upright;
  if (!type || !facts.format || !isKeepable(facts.format) || !width || !height) {
    return null;
  }
  return { buffer, bytes: buffer.length, width, height, type };
}

/**
 * Decodes every frame of a provider's image once before a tool reports success. Returns `null` for
 * an unsupported format, a damaged image, or one over the pixel or frame limit. The original bytes
 * stay intact unless `targetFormat` differs from their format; then anything sharp can decode, AVIF
 * and TIFF included, is converted. An image that nobody can look at right now stays as it is.
 */
export async function verifyImageBuffer(
  inputBuffer: Buffer,
  options?: { targetFormat?: string },
): Promise<VerifiedImageBuffer | null> {
  const target = options?.targetFormat?.trim().toLowerCase();
  return verifyPicture(inputBuffer, { format: target === 'jpg' ? 'jpeg' : target }).then(
    (picture) => picture && describe(picture.buffer, picture.facts),
    (error) => keepDelivered(inputBuffer, error),
  );
}

export interface VerifiedBase64Image extends VerifiedImageBuffer {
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

/**
 * Like `describeImageBuffer`, for bytes that may turn out not to be an image. When nobody can look at
 * the image right now, its first bytes still tell the type, which is enough to sign it.
 */
async function describeOrKeep(
  buffer: Buffer,
): Promise<{ buffer: Buffer; type?: string; width?: number; height?: number }> {
  try {
    return (await describeImageBuffer(buffer)) ?? { buffer };
  } catch (error) {
    return error instanceof PictureServiceError
      ? { buffer, type: sniffImageMimeType(buffer) }
      : { buffer };
  }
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
 *
 * An image that nobody can process right now is kept as it is, unless it needs the watermark. It is
 * signed all the same.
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

  let resized: PreparedImageBuffer;
  try {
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

    resized = await options.resize(
      inputBuffer,
      output.resolution,
      options.endpoint,
      watermarkActive ? { keepExif: true } : undefined,
    );
  } catch (error) {
    if (watermarkActive) {
      throw error;
    }
    resized = keepDelivered(inputBuffer, error);
  }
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
 * The size of an image as people see it, with its EXIF rotation applied. Empty when nobody can look
 * at it right now: an image can be stored without.
 */
export async function readImageSize(buffer: Buffer): Promise<Partial<PictureSize>> {
  if (buffer.length === 0) {
    throw new InvalidImageError();
  }
  try {
    const { upright } = await inspectPicture(buffer);
    if (!upright.width || !upright.height || upright.width <= 0 || upright.height <= 0) {
      throw new InvalidImageError();
    }
    return upright;
  } catch (error) {
    if (error instanceof PictureServiceError) {
      return {};
    }
    return rethrowImageError(error);
  }
}

/** Generated GIF and WebP animations need a single pass in their own format. */
export async function resizeAnimation(
  input: Buffer,
  fit: PictureFit,
  options?: PictureOptions,
): Promise<(Picture & { format: 'gif' | 'webp' }) | undefined> {
  const type = sniffImageMimeType(input);
  if (type !== 'image/gif' && type !== 'image/webp') {
    return;
  }
  const facts = await inspectPicture(input, options);
  if (facts.pages === 1) {
    return;
  }
  const format = facts.format;
  if ((format !== 'gif' && format !== 'webp') || !withinPictureLimits(input, facts)) {
    throw new InvalidImageError();
  }
  const image = await changePicture(
    input,
    [{ animated: true, upright: true, fit, format }],
    options,
  );
  if (image.facts.pages !== facts.pages) {
    throw new InvalidImageError();
  }
  return { ...image, format };
}

/** Turns an image upright and fits it into the size that `resolution` allows, never enlarging it. */
export async function resizeImageBuffer(
  inputBuffer: Buffer,
  resolution: ImageGenerationResolution,
  endpoint?: string,
  options?: ResizeImageOptions,
): Promise<PreparedImageBuffer & PictureSize> {
  const { keepExif, wait } = options ?? {};
  const fit = fitResolution(resolution, endpoint);
  if (inputBuffer.length === 0) {
    throw new InvalidImageError();
  }
  // The watermark pass needs the still image with its EXIF intact.
  const animation = keepExif
    ? undefined
    : await resizeAnimation(inputBuffer, fit, { wait }).catch(rethrowImageError);
  const { buffer, facts } =
    animation ??
    (await changePicture(inputBuffer, [{ upright: true, fit, keepExif }], {
      wait,
    }).catch(rethrowImageError));
  return {
    buffer,
    bytes: buffer.length,
    width: facts.width,
    height: facts.height,
    type: resolveImageMimeType(facts),
  };
}

/** Scales an image to `width` and writes it in the given format. */
export async function resizeAndConvert({
  inputBuffer,
  desiredFormat,
  width = 150,
}: {
  inputBuffer: Buffer;
  desiredFormat?: string;
  width?: number;
}): Promise<{ buffer: Buffer; width: number; height: number; bytes: number }> {
  if (!desiredFormat || !isKeepable(desiredFormat)) {
    throw new Error(`Unsupported image output type: ${desiredFormat}`);
  }
  if (inputBuffer.length === 0) {
    throw new InvalidImageError();
  }
  const { buffer, facts } = await changePicture(inputBuffer, [
    { fit: { to: 'exactly', width }, format: desiredFormat },
  ]).catch(rethrowImageError);
  return { buffer, width: facts.width, height: facts.height, bytes: buffer.length };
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
  const tempPath = path.join(path.dirname(options.filepath), `.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tempPath, outputBuffer);
    await fs.rename(tempPath, options.filepath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}
