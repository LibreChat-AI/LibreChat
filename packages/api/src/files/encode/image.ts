import { Providers } from '@librechat/agents';
import {
  FileSources,
  VisionModes,
  ImageDetail,
  ContentTypes,
  EModelEndpoint,
  paramEndpoints,
  normalizeEndpointName,
} from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { AxiosInstance } from 'axios';
import type { MissingAttachmentHandler, SentAttachmentHandler } from './utils';
import type { RequestBody, StrategyFunctions } from '~/types';
import type { DocumentRecipient } from './document';
import type { TurnCaller } from '~/agents/scope';
import {
  getFileStream,
  AttachmentSizeError,
  skipMissingAttachment,
  getConfiguredFileSizeLimit,
} from './utils';
import {
  getOutboundTimeoutMs,
  outboundRequestBudget,
  configuredRequestBudget,
} from '~/utils/timeouts';
import { getImageSizeLimit, validateImage } from '~/files/validation';
import { usesVertexAI } from '~/endpoints/anthropic/vertex';
import { resolveVision } from '~/endpoints/vision';
import { sniffImageMimeType } from '~/files/mime';
import { runGuardedEncode } from './memoryGuard';
import { logAxiosError } from '~/utils/axios';

type ImageEncodingFile = Pick<
  IMongoFile,
  | 'file_id'
  | 'temp_file_id'
  | 'filepath'
  | 'storageKey'
  | 'filename'
  | 'type'
  | 'height'
  | 'width'
  | 'embedded'
  | 'metadata'
> &
  Partial<Pick<IMongoFile, 'source' | 'bytes'>>;

type ImageEntry = [ImageEncodingFile, string | null];

interface ImageStrategy extends StrategyFunctions {
  prepareImagePayload?: (
    req: ImageCaller,
    file: ImageEncodingFile,
  ) => Promise<[ImageEncodingFile, string]>;
}

interface ImageEncodingDependencies {
  getStrategyFunctions: (source: string) => ImageStrategy;
  httpClient: Pick<AxiosInstance, 'get'>;
}

interface ImageResult {
  files: Array<
    Pick<
      ImageEncodingFile,
      'file_id' | 'filepath' | 'filename' | 'type' | 'height' | 'width' | 'embedded' | 'metadata'
    >
  >;
  image_urls: Array<
    | Agents.MessageContentImageUrl
    | { type: ContentTypes.IMAGE_URL; inlineData: { mimeType: string; data: string } }
    | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  >;
}

const base64Only = new Set<string>([
  EModelEndpoint.google,
  EModelEndpoint.anthropic,
  'Ollama',
  'ollama',
  EModelEndpoint.bedrock,
]);

const blobStorageSources = new Set<string>([
  FileSources.azure_blob,
  FileSources.s3,
  FileSources.firebase,
  FileSources.cloudfront,
]);

/** The body may choose the detail an image is sent with. */
export type ImageCaller = TurnCaller & { body: Pick<RequestBody, 'imageDetail'> };
export class AttachmentStorageError extends Error {
  readonly code = 'ATTACHMENT_STORAGE_ERROR';

  constructor() {
    super('An attached file could not be read from storage. Try again or upload it again.');
    this.name = 'AttachmentStorageError';
  }
}

type ImageReader = Pick<
  DocumentRecipient,
  'provider' | 'endpoint' | 'model' | 'vision' | 'text_only' | 'model_parameters'
>;

interface ResolvedImageReader {
  provider: string;
  endpoint?: string;
}

function normalizeImageEndpoint(
  endpoint?: string | null,
  provider?: string | null,
): string | undefined {
  const raw = endpoint ?? provider ?? undefined;
  return raw === EModelEndpoint.agents ? (provider ?? undefined) : raw;
}

/** Whether `agent` actually receives image blocks in its requests (text-only agents omit them). */
function readsImages(req: TurnCaller, agent: ImageReader): boolean {
  if (agent.vision === false || agent.text_only === true) {
    return false;
  }
  if (agent.vision === true) {
    return true;
  }
  const endpoint = agent.endpoint ?? agent.provider;
  if (!endpoint) {
    return true;
  }
  const isCustom = !paramEndpoints.has(endpoint);
  const customEndpointConfig = isCustom
    ? req.config?.endpoints?.custom?.find(
        (item) => normalizeEndpointName(item.name ?? '') === normalizeEndpointName(endpoint),
      )
    : undefined;
  return (
    resolveVision({
      appConfig: req.config,
      endpoint,
      model: agent.model_parameters?.model ?? agent.model,
      customEndpointConfig,
      textOnly: agent.text_only ?? undefined,
    }) !== false
  );
}

/** Deduplicated `(provider, endpoint)` pairs for agents that read the image history. */
function getImageReaders(
  req: TurnCaller,
  primary: ImageReader,
  recipients?: Iterable<DocumentRecipient>,
): ResolvedImageReader[] {
  const candidates: ImageReader[] = [primary];
  for (const recipient of recipients ?? []) {
    if (recipient != null && (recipient.provider != null || recipient.endpoint != null)) {
      candidates.push(recipient);
    }
  }
  const readers: ResolvedImageReader[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const endpoint = normalizeImageEndpoint(candidate.endpoint, candidate.provider);
    const provider = candidate.provider ?? endpoint ?? '';
    if (!readsImages(req, { ...candidate, endpoint })) {
      continue;
    }
    const key = `${provider}:${endpoint ?? ''}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    readers.push({ provider, endpoint });
  }
  return readers;
}

/** Returns the tightest per-image byte limit across every agent reading the image history. */
function getLowestImageSizeLimit(
  req: TurnCaller,
  readers: readonly ResolvedImageReader[],
): number | undefined {
  const anthropicOnVertex = usesVertexAI(
    req.config?.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig,
  );
  let lowest: number | undefined;
  for (const { provider, endpoint } of readers) {
    const configuredLimit = getConfiguredFileSizeLimit(req, {
      provider: provider as Providers,
      endpoint,
      explicit: true,
    });
    const vertex = endpoint === EModelEndpoint.anthropic && anthropicOnVertex;
    const limit = getImageSizeLimit(provider, configuredLimit, { endpoint, vertex });
    if (limit != null && (lowest == null || limit < lowest)) {
      lowest = limit;
    }
  }
  return lowest;
}

/** Owns source selection, guarded reads, validation and provider-specific image formatting. */
export async function encodeAndFormatImages(
  req: ImageCaller,
  files: ImageEncodingFile[] | null | undefined,
  params: {
    provider?: string;
    endpoint?: string;
    agentEndpoint?: string | null;
    model?: string | null;
    modelParameters?: { model?: string | null } | null;
    modelOptions?: { model?: string | null } | null;
    fallbackModel?: string | null;
    vision?: boolean;
    textOnly?: boolean | null;
    /** The other agents that read the same history: chain, handoff and added conversation. */
    recipients?: Iterable<DocumentRecipient>;
    imageDetail?: Agents.ImageDetail;
    onMissingFile?: MissingAttachmentHandler;
    onSentFile?: SentAttachmentHandler;
  },
  { getStrategyFunctions, httpClient }: ImageEncodingDependencies,
  mode?: string,
): Promise<ImageResult> {
  const { provider, onMissingFile, onSentFile } = params;
  const endpoint = params.agentEndpoint ?? params.endpoint;
  const effectiveEndpoint = normalizeImageEndpoint(endpoint, provider);
  const promises: Array<ImageEntry | Promise<ImageEntry>> = [];
  const encodingMethods: Record<string, ImageStrategy> = {};
  const result: ImageResult = { files: [], image_urls: [] };
  const missingFiles = new Set<ImageEncodingFile>();

  if (!files?.length) {
    return result;
  }

  const primaryModel =
    params.modelParameters?.model ??
    params.model ??
    params.modelOptions?.model ??
    params.fallbackModel;
  const imageReaders = getImageReaders(
    req,
    {
      provider,
      endpoint: effectiveEndpoint,
      model: primaryModel,
      vision: params.vision,
      text_only: params.textOnly,
    },
    params.recipients,
  );
  const requiresBase64 =
    (effectiveEndpoint != null && base64Only.has(effectiveEndpoint)) ||
    imageReaders.some((reader) => reader.endpoint != null && base64Only.has(reader.endpoint));

  /** A later synchronous throw abandons earlier in-flight reads; keep their rejections handled. */
  const track = (entry: Promise<ImageEntry>): Promise<ImageEntry> => {
    entry.catch(() => undefined);
    return entry;
  };

  for (const file of files) {
    const source = file.source ?? FileSources.local;
    if (!file.height) {
      promises.push([file, null]);
      continue;
    }

    if (blobStorageSources.has(source)) {
      promises.push(
        track(
          runGuardedEncode(file.bytes ?? 0, () =>
            getFileStream(
              req,
              file,
              encodingMethods,
              getStrategyFunctions,
              configuredRequestBudget(req.config, 'imageFetchMs'),
            ),
          ).then(
            (processedFile): ImageEntry => [file, processedFile?.content ?? null],
            (error: unknown): ImageEntry => {
              if (skipMissingAttachment(error, file, onMissingFile)) {
                missingFiles.add(file);
                return [file, null];
              }
              if (typeof error === 'object' && error != null && 'bufferedData' in error) {
                delete (error as { bufferedData?: unknown }).bufferedData;
              }
              throw new AttachmentStorageError();
            },
          ),
        ),
      );
      continue;
    }

    if (!encodingMethods[source]) {
      encodingMethods[source] = getStrategyFunctions(source);
    }
    const preparePayload = encodingMethods[source].prepareImagePayload;
    if (!preparePayload) {
      throw new Error(`Encoding function not implemented for ${source}`);
    }

    if (source !== FileSources.local && requiresBase64) {
      const entry = runGuardedEncode<ImageEntry>(file.bytes ?? 0, async () => {
        const [preparedFile, imageURL] = await preparePayload(req, file);
        const fetchTimeoutMs = getOutboundTimeoutMs(req.config, 'imageFetchMs');
        try {
          const response = await httpClient.get<ArrayBuffer>(imageURL, {
            responseType: 'arraybuffer',
            ...outboundRequestBudget(fetchTimeoutMs, 'imageFetchMs'),
          });
          return [preparedFile, Buffer.from(response.data).toString('base64')];
        } catch (error) {
          const message = 'Error fetching image to convert to base64';
          throw new Error(logAxiosError({ message, error }));
        }
      });
      promises.push(track(entry));
      continue;
    }
    promises.push(track(preparePayload(req, file)));
  }

  const detail = params.imageDetail ?? req.body.imageDetail ?? ImageDetail.auto;
  const formattedImages = await Promise.all(promises);
  const effectiveLimit = getLowestImageSizeLimit(req, imageReaders);

  for (const [file, imageContent] of formattedImages) {
    if (missingFiles.has(file)) {
      continue;
    }
    const fileMetadata: ImageResult['files'][number] = {
      type: file.type,
      file_id: file.file_id,
      filepath: file.filepath,
      filename: file.filename,
      embedded: !!file.embedded,
      metadata: file.metadata,
    };
    if (file.height && file.width) {
      fileMetadata.height = file.height;
      fileMetadata.width = file.width;
    }
    result.files.push(fileMetadata);

    if (!imageContent) {
      continue;
    }

    const isURL = imageContent.startsWith('http');
    // Historical uploads may have a stored type that disagrees with their bytes.
    let mediaType = file.type;
    if (!isURL) {
      const imageBuffer = Buffer.from(imageContent, 'base64');
      mediaType = sniffImageMimeType(imageBuffer) ?? file.type;
      const validation = await validateImage(imageBuffer, imageBuffer.length, '', effectiveLimit);
      if (validation.limit != null) {
        throw new AttachmentSizeError(file.file_id, file.filename, validation.limit);
      }
      if (!validation.isValid) {
        throw new Error(`Image validation failed for ${file.filename}: ${validation.error}`);
      }
    }

    const url = isURL ? imageContent : `data:${mediaType};base64,${imageContent}`;
    if (mode === VisionModes.agents) {
      result.image_urls.push({ type: ContentTypes.IMAGE_URL, image_url: { url, detail } });
    } else if (effectiveEndpoint === EModelEndpoint.google && mode === VisionModes.generative) {
      result.image_urls.push({
        type: ContentTypes.IMAGE_URL,
        inlineData: { mimeType: mediaType, data: imageContent },
      });
    } else if (effectiveEndpoint === EModelEndpoint.google) {
      result.image_urls.push({ type: ContentTypes.IMAGE_URL, image_url: url });
    } else if (effectiveEndpoint === EModelEndpoint.anthropic) {
      result.image_urls.push({
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: imageContent },
      });
    } else {
      result.image_urls.push({ type: ContentTypes.IMAGE_URL, image_url: { url, detail } });
    }
    onSentFile?.(fileMetadata);
  }
  return result;
}
