import { EImageOutputType } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Dispatcher } from 'undici';
import type FormData from 'form-data';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import type { ExtendedJsonSchema } from '../registry/schema';
import { getOutboundTimeoutMs } from '~/utils/timeouts';
import { ToolInputError } from '../format';

/** Default descriptions for image generation tool  */
const DEFAULT_IMAGE_GEN_DESCRIPTION =
  `Generates high-quality, original images based solely on text, not using any uploaded reference images.

When to use \`image_gen_oai\`:
- To create entirely new images from detailed text descriptions that do NOT reference any image files.

When NOT to use \`image_gen_oai\`:
- If the user has uploaded any images and requests modifications, enhancements, or remixing based on those uploads → use \`image_edit_oai\` instead.

Generated image IDs will be returned in the response, so you can refer to them in future requests made to \`image_edit_oai\`.` as const;

const getImageGenDescription = () => {
  return process.env.IMAGE_GEN_OAI_DESCRIPTION || DEFAULT_IMAGE_GEN_DESCRIPTION;
};

/** Default prompt descriptions  */
const DEFAULT_IMAGE_GEN_PROMPT_DESCRIPTION = `Describe the image you want in detail. 
      Be highly specific—break your idea into layers: 
      (1) main concept and subject,
      (2) composition and position,
      (3) lighting and mood,
      (4) style, medium, or camera details,
      (5) important features (age, expression, clothing, etc.),
      (6) background.
      Use positive, descriptive language and specify what should be included, not what to avoid. 
      List number and characteristics of people/objects, and mention style/technical requirements (e.g., "DSLR photo, 85mm lens, golden hour").
      Do not reference any uploaded images—use for new image creation from text only.` as const;

const getImageGenPromptDescription = () => {
  return process.env.IMAGE_GEN_OAI_PROMPT_DESCRIPTION || DEFAULT_IMAGE_GEN_PROMPT_DESCRIPTION;
};

/** Default description for image editing tool  */
const DEFAULT_IMAGE_EDIT_DESCRIPTION =
  `Generates high-quality, original images based on text and one or more uploaded/referenced images.

When to use \`image_edit_oai\`:
- The user wants to modify, extend, or remix one **or more** uploaded images, either:
- Previously generated, or in the current request (both to be included in the \`image_ids\` array).
- Always when the user refers to uploaded images for editing, enhancement, remixing, style transfer, or combining elements.
- Any current or existing images are to be used as visual guides.
- If there are any files in the current request, they are more likely than not expected as references for image edit requests.

When NOT to use \`image_edit_oai\`:
- Brand-new generations that do not rely on an existing image → use \`image_gen_oai\` instead.

Both generated and referenced image IDs will be returned in the response, so you can refer to them in future requests made to \`image_edit_oai\`.
`.trim();

const getImageEditDescription = () => {
  return process.env.IMAGE_EDIT_OAI_DESCRIPTION || DEFAULT_IMAGE_EDIT_DESCRIPTION;
};

const DEFAULT_IMAGE_EDIT_PROMPT_DESCRIPTION = `Describe the changes, enhancements, or new ideas to apply to the uploaded image(s).
      Be highly specific—break your request into layers: 
      (1) main concept or transformation,
      (2) specific edits/replacements or composition guidance,
      (3) desired style, mood, or technique,
      (4) features/items to keep, change, or add (such as objects, people, clothing, lighting, etc.).
      Use positive, descriptive language and clarify what should be included or changed, not what to avoid.
      Always base this prompt on the most recently uploaded reference images.`;

const getImageEditPromptDescription = () => {
  return process.env.IMAGE_EDIT_OAI_PROMPT_DESCRIPTION || DEFAULT_IMAGE_EDIT_PROMPT_DESCRIPTION;
};

/** `auto` or `WIDTHxHEIGHT`; the image API enforces which dimensions the configured model supports. */
export const IMAGE_SIZE_PATTERN = '^(auto|[1-9][0-9]*x[1-9][0-9]*)$';

const supportsExtendedQuality = [
  'gpt-image-2.5-flare',
  'gpt-image-2.5-flare-2026-09-08',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-sunburst-2026-09-08',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-flare',
].includes(process.env.IMAGE_GEN_OAI_MODEL || 'gpt-image-2.5-flare');

const imageQualitySchema: ExtendedJsonSchema = {
  type: 'string',
  enum: supportsExtendedQuality
    ? ['auto', 'high', 'medium', 'low', 'xhigh', 'max']
    : ['auto', 'high', 'medium', 'low'],
  description: supportsExtendedQuality
    ? 'The quality of the image. One of auto (default), high, medium, low, xhigh, or max.'
    : 'The quality of the image. One of auto (default), high, medium, or low.',
};

export const resolveImageOutputFormat = (
  background: string | null | undefined,
  outputFormat: string | null | undefined,
  onFallback?: () => void,
): string => {
  const normalized = outputFormat?.trim().toLowerCase() || EImageOutputType.PNG;
  if (
    background?.trim().toLowerCase() === 'transparent' &&
    normalized !== EImageOutputType.PNG &&
    normalized !== EImageOutputType.WEBP
  ) {
    onFallback?.();
    return EImageOutputType.PNG;
  }
  return normalized;
};

export const appendImageEditOptions = (
  formData: FormData,
  options: {
    background?: string | null;
    configuredOutputFormat?: string | null;
    quality?: string | null;
    size?: string | null;
    onFallback?: () => void;
  },
): string => {
  const background = options.background?.trim().toLowerCase() || 'auto';
  const quality = options.quality?.trim() || 'auto';
  const size = options.size?.trim() || 'auto';
  const outputFormat = resolveImageOutputFormat(
    background,
    options.configuredOutputFormat,
    options.onFallback,
  );

  if (background !== 'auto') {
    formData.append('background', background);
  }
  formData.append('output_format', outputFormat);
  formData.append('quality', quality);
  formData.append('size', size);

  return outputFormat;
};

const imageBackgroundSchema: ExtendedJsonSchema = {
  type: 'string',
  enum: ['transparent', 'opaque', 'auto'],
  description:
    'Sets transparency for the background. Must be one of transparent, opaque or auto (default). When transparent, the output format defaults to PNG unless PNG or WebP is configured.',
};

const imageGenOaiJsonSchema: ExtendedJsonSchema = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: getImageGenPromptDescription(),
    },
    background: imageBackgroundSchema,
    quality: imageQualitySchema,
    size: {
      type: 'string',
      pattern: IMAGE_SIZE_PATTERN,
      description:
        'The size of the generated image as WIDTHxHEIGHT in pixels, or auto (default). Common sizes: 1024x1024, 1536x1024 (landscape), 1024x1536 (portrait). Models that support custom dimensions accept others, e.g. 2048x2048 or 3840x2160; the image API rejects sizes the configured model does not support.',
    },
  },
  required: ['prompt'],
};

const imageEditOaiJsonSchema: ExtendedJsonSchema = {
  type: 'object',
  properties: {
    image_ids: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: `IDs (image ID strings) of previously generated or uploaded images that should guide the edit.

Guidelines:
- If the user's request depends on any prior image(s), copy their image IDs into the \`image_ids\` array (in the same order the user refers to them).  
- Never invent or hallucinate IDs; only use IDs that are still visible in the conversation context.
- If no earlier image is relevant, omit the field entirely.`,
    },
    prompt: {
      type: 'string',
      description: getImageEditPromptDescription(),
    },
    background: imageBackgroundSchema,
    quality: imageQualitySchema,
    size: {
      type: 'string',
      pattern: IMAGE_SIZE_PATTERN,
      description:
        'The size of the generated images as WIDTHxHEIGHT in pixels, or auto (default). Common sizes: 1024x1024, 1536x1024, 1024x1536; dall-e-2 uses 256x256, 512x512 or 1024x1024. Models that support custom dimensions accept others, e.g. 3840x2160.',
    },
  },
  required: ['image_ids', 'prompt'],
};

export const oaiToolkit: {
  readonly image_gen_oai: {
    readonly name: 'image_gen_oai';
    readonly description: string;
    readonly schema: ExtendedJsonSchema;
    readonly responseFormat: 'content_and_artifact';
  };
  readonly image_edit_oai: {
    readonly name: 'image_edit_oai';
    readonly description: string;
    readonly schema: ExtendedJsonSchema;
    readonly responseFormat: 'content_and_artifact';
  };
} = {
  image_gen_oai: {
    name: 'image_gen_oai' as const,
    description: getImageGenDescription(),
    schema: imageGenOaiJsonSchema,
    responseFormat: 'content_and_artifact' as const,
  } as const,
  image_edit_oai: {
    name: 'image_edit_oai' as const,
    description: getImageEditDescription(),
    schema: imageEditOaiJsonSchema,
    responseFormat: 'content_and_artifact' as const,
  },
} as const;

/** Resolve every edit input before opening streams, preserving order and repeated IDs. */
export async function resolveImageEditFiles<T extends { file_id: string }>(
  ids: string[],
  images: T[],
  fetchFiles: (ids: string[]) => Promise<T[] | null>,
): Promise<T[]> {
  const files = new Map(images.map((file) => [file.file_id, file]));
  const pending = ids.filter((id) => !files.has(id));
  if (pending.length) {
    const fetched = await fetchFiles(pending);
    for (const file of fetched ?? []) {
      files.set(file.file_id, file);
    }
  }

  const ordered: T[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const file = files.get(id);
    if (file) {
      ordered.push(file);
    } else {
      missing.push(id);
    }
  }
  if (missing.length || !ids.length) {
    const available = images.map((file) => file.file_id);
    const reason = missing.length
      ? `Unknown image IDs: ${JSON.stringify(missing)}.`
      : 'Missing image IDs.';
    throw new ToolInputError(
      `${reason} Available image IDs in this conversation: ${JSON.stringify(available)}. Retry with valid image_ids.`,
    );
  }
  return ordered;
}

/** Text the model receives when an image API answers without image data. */
export const EMPTY_IMAGE_MESSAGE =
  'No image was returned by the image API. The provider may have declined this prompt, so ask the user to rephrase it; if this keeps happening, check the image API configuration.';

/**
 * The first base64 image of an OpenAI-compatible images response, or `undefined`
 * when the provider answered without one: a proxy can return HTTP 200 with an
 * empty `data` array after a provider filter declines the prompt.
 */
export function getImageData(
  response?: { data?: Array<{ b64_json?: string | null }> | null } | null,
): string | undefined {
  return response?.data?.[0]?.b64_json ?? undefined;
}

export type ImageGenDispatcherFactory = (options: DispatcherTimeoutOptions) => Dispatcher;

export type ImageGenClientOptions = {
  timeout: number;
  fetchOptions: { dispatcher: Dispatcher };
};

/** OpenAI client options for `image_gen_oai`, bounded by `timeouts.imageGenerationMs`. */
export function getImageGenClientOptions(
  appConfig: Pick<AppConfig, 'timeouts'> | null | undefined,
  getDispatcher: ImageGenDispatcherFactory,
): ImageGenClientOptions {
  const timeout = getOutboundTimeoutMs(appConfig, 'imageGenerationMs');
  /** undici's default 300 s headers/body timeouts would otherwise end a longer request first */
  return {
    timeout,
    fetchOptions: {
      dispatcher: getDispatcher({ headersTimeout: timeout, bodyTimeout: timeout }),
    },
  };
}
