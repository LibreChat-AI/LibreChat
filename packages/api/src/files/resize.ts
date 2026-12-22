import sharp from 'sharp';
import type { Artifacts, FormattedContent } from '~/mcp/types';
import type { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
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
  | { percentage?: number; px?: number; keepOriginal?: boolean };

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

/**
 * Splits `fileConfig.imageGeneration` (or an explicit `resolution`) into whether generated images
 * are stored as the image service returned them, and the resolution to resize to otherwise.
 * An object without `percentage` or `px` resizes like the default instead of being rejected.
 */
export function resolveImageGenerationOutput(setting?: ImageGenerationSetting): {
  keepOriginal: boolean;
  resolution: ImageGenerationResolution;
} {
  if (!setting || typeof setting !== 'object') {
    return { keepOriginal: false, resolution: setting ?? 'high' };
  }
  const { keepOriginal = false, percentage, px } = setting;
  const size: { percentage?: number; px?: number } = {};
  if (typeof percentage === 'number') {
    size.percentage = percentage;
  }
  if (typeof px === 'number') {
    size.px = px;
  }
  const hasSize = size.percentage !== undefined || size.px !== undefined;
  return { keepOriginal: keepOriginal === true, resolution: hasSize ? size : 'high' };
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
 * when `keepOriginal` is enabled, otherwise delegates to `resize`.
 */
export async function prepareGeneratedImage(
  inputBuffer: Buffer,
  options: {
    setting?: ImageGenerationSetting;
    endpoint?: string;
    resize: (
      buffer: Buffer,
      resolution: ImageGenerationResolution,
      endpoint?: string,
    ) => Promise<PreparedImageBuffer>;
  },
): Promise<PreparedImageBuffer> {
  const output = resolveImageGenerationOutput(options.setting);
  if (output.keepOriginal) {
    const described = await describeImageBuffer(inputBuffer);
    if (described) {
      return described;
    }
  }
  return options.resize(inputBuffer, output.resolution, options.endpoint);
}
