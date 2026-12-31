import path from 'path';
import { v4 } from 'uuid';
import { inferMimeType } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ImageGenerationSetting, PreparedImageBuffer, ResizeImageOptions } from './resize';
import type { DeleteStoredFile, StoredUploadCleanup } from './orphan';
import type { ImageGenerationResolution } from './resolution';
import type { ProviderImage } from './credentials';
import type { PictureSize } from './pictures';
import { prepareGeneratedImage, prepareUploadedImageBuffer } from './resize';
import { getGeneratedFileDeliveryFields } from './upload/routing';
import { withStoredUploadCleanup } from './orphan';
import { prefixFileName } from '~/utils/files';
import { generatedImageNames } from './format';

export interface ImagePersistenceUser {
  id: string;
  tenantId?: string;
}

export interface ImagePersistenceRequest {
  user: ImagePersistenceUser;
  config?: AppConfig & {
    imageOutputType?: string;
  };
  file?: {
    originalname: string;
  };
  body?: {
    endpoint?: string;
    conversationId?: string;
    isTemporary?: unknown;
  };
}

export interface ImageStorageStrategy {
  saveBuffer: (params: {
    userId: string;
    fileName: string;
    buffer: Buffer;
    tenantId?: string;
  }) => Promise<string>;
  deleteFile?: DeleteStoredFile;
}

export interface ImagePersistenceDeps<TFile = unknown> {
  getRetentionExpiry: (req: ImagePersistenceRequest) => Promise<Record<string, unknown>>;
  getFileStrategy: (appConfig: AppConfig | undefined, options: { isImage: true }) => string;
  getStrategyFunctions: (source: string) => ImageStorageStrategy;
  getStorageMetadata: (params: { filepath?: string | null; source?: string | null }) => {
    storageKey?: string;
    storageRegion?: string;
  };
  createFile: (data: Record<string, unknown>, upsert?: boolean) => Promise<TFile>;
  recordExists: StoredUploadCleanup['recordExists'];
  logger: StoredUploadCleanup['logger'];
  createId?: () => string;
}

export interface UploadImageBufferMetadata {
  buffer: Buffer;
  width?: number;
  height?: number;
  bytes?: number;
  filename?: string;
  file_id?: string;
  type?: string;
}

export interface UploadImageBufferParams {
  req: ImagePersistenceRequest;
  context?: string;
  metadata?: UploadImageBufferMetadata;
  resize?: boolean;
  toolName?: string;
}

export interface UploadImageBufferDeps<TFile = unknown> extends ImagePersistenceDeps<TFile> {
  resizeAndConvert: (params: {
    inputBuffer: Buffer;
    desiredFormat?: string;
  }) => Promise<{ buffer: Buffer; width: number; height: number; bytes: number }>;
}

export interface SaveBase64ImageParams {
  req: ImagePersistenceRequest;
  file_id?: string;
  filename: string;
  endpoint?: string;
  context?: string;
  resolution?: ImageGenerationSetting;
  toolName?: string;
  /** The image service's own bytes, when the tool changed them before returning. */
  provider?: ProviderImage;
  /** `file_id` of the image an area edit was made from. */
  editedFrom?: string;
  /** Its stored bytes, named as the parent in the signed record. */
  parent?: Buffer;
  /** The size of a finished copy, which is stored as it is: not resized, marked or signed. */
  size?: PictureSize;
}

export interface SaveBase64ImageDeps<TFile = unknown> extends ImagePersistenceDeps<TFile> {
  resizeImageBuffer: (
    buffer: Buffer,
    resolution: ImageGenerationResolution,
    endpoint?: string,
    resizeOptions?: ResizeImageOptions,
  ) => Promise<PreparedImageBuffer>;
  getExtension: (mimeType: string) => string | null;
}

/**
 * Converts a base64 data URL (or raw base64 string) to a buffer and declared MIME type.
 */
export function base64ToBuffer(base64String: string): { buffer: Buffer; type: string } {
  try {
    const typeMatch = base64String.match(/^data:([A-Za-z-+/]+);base64,/);
    const type = typeMatch ? typeMatch[1] : '';

    const base64Data = base64String.replace(/^data:([A-Za-z-+/]+);base64,/, '');

    if (!base64Data) {
      throw new Error('Invalid base64 string');
    }

    return {
      buffer: Buffer.from(base64Data, 'base64'),
      type,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to convert base64 to buffer: ${message}`);
  }
}

async function persistStoredImage<TFile>({
  req,
  source,
  file_id,
  storageFileName,
  buffer,
  saveBuffer,
  retentionExpiryPromise,
  record,
  getStrategyFunctions,
  getStorageMetadata,
  createFile,
  recordExists,
  logger,
}: {
  req: ImagePersistenceRequest;
  source: string;
  file_id: string;
  storageFileName: string;
  buffer: Buffer;
  saveBuffer: ImageStorageStrategy['saveBuffer'];
  retentionExpiryPromise: Promise<Record<string, unknown>>;
  record: Record<string, unknown>;
  getStrategyFunctions: (source: string) => ImageStorageStrategy;
  getStorageMetadata: ImagePersistenceDeps<TFile>['getStorageMetadata'];
  createFile: (data: Record<string, unknown>, upsert?: boolean) => Promise<TFile>;
  recordExists: StoredUploadCleanup['recordExists'];
  logger: StoredUploadCleanup['logger'];
}): Promise<TFile> {
  const filepath = await saveBuffer({
    userId: req.user.id,
    fileName: storageFileName,
    buffer,
    tenantId: req.user.tenantId,
  });
  const storageMetadata = getStorageMetadata({ filepath, source });
  const storedCleanup: StoredUploadCleanup = {
    req,
    logger,
    recordExists,
    resolveDeleteFile: () => getStrategyFunctions(source).deleteFile,
    stored: { file_id, filepath, source, ...storageMetadata },
  };
  return withStoredUploadCleanup({ ...storedCleanup, trackWrite: true }, async (beginWrite) => {
    const retentionExpiry = await retentionExpiryPromise;
    beginWrite();
    return createFile(
      {
        ...record,
        file_id,
        filepath,
        source,
        ...storageMetadata,
        ...retentionExpiry,
        user: req.user.id,
        tenantId: req.user.tenantId,
      },
      true,
    );
  });
}

/**
 * Resizes/watermarks an image buffer as configured, saves it to storage, and persists its
 * file record with cleanup on failure and normal delivery-path resolution for generated outputs.
 */
export async function uploadImageBuffer<TFile = unknown>(
  {
    req,
    context,
    metadata = {} as UploadImageBufferMetadata,
    resize = true,
    toolName,
  }: UploadImageBufferParams,
  deps: UploadImageBufferDeps<TFile>,
): Promise<TFile> {
  const retentionExpiryPromise = deps.getRetentionExpiry(req);
  const appConfig = req.config;
  const source = deps.getFileStrategy(appConfig, { isImage: true });
  const { saveBuffer } = deps.getStrategyFunctions(source);
  const createId = deps.createId ?? v4;
  let { buffer, width, height, bytes, filename, file_id, type } = metadata;

  if (resize) {
    file_id = createId();
    type = `image/${appConfig?.imageOutputType}`;
    ({ buffer, width, height, bytes } = await deps.resizeAndConvert({
      inputBuffer: buffer,
      desiredFormat: appConfig?.imageOutputType,
    }));
    const originalName = req.file?.originalname ?? '';
    filename = `${path.basename(originalName, path.extname(originalName))}.${
      appConfig?.imageOutputType
    }`;
  }

  ({ buffer, width, height, bytes, type } = await prepareUploadedImageBuffer(
    { buffer, width, height, bytes, type },
    { context, setting: appConfig?.fileConfig?.imageGeneration, toolName, resized: resize },
  ));

  const resolvedFileId = file_id ?? '';
  const storageFileName = prefixFileName(`${resolvedFileId}-`, filename ?? '');
  const deliveryMimeType = type || (filename ? inferMimeType(filename, '') : '');

  return persistStoredImage({
    req,
    source,
    file_id: resolvedFileId,
    storageFileName,
    buffer,
    saveBuffer,
    retentionExpiryPromise,
    record: {
      bytes,
      filename,
      context,
      type,
      width,
      height,
      ...getGeneratedFileDeliveryFields({
        mimeType: deliveryMimeType,
        context,
        config: appConfig,
        endpoint: req.body?.endpoint,
      }),
    },
    getStrategyFunctions: deps.getStrategyFunctions,
    getStorageMetadata: deps.getStorageMetadata,
    createFile: deps.createFile,
    recordExists: deps.recordExists,
    logger: deps.logger,
  });
}

/**
 * Decodes, resizes/watermarks, stores, and records a base64-encoded generated image, resolving
 * `llmDeliveryPath` through normal delivery-path resolution.
 */
export async function saveBase64Image<TFile = unknown>(
  url: string,
  {
    req,
    file_id: _file_id,
    filename: _filename,
    endpoint,
    context,
    resolution,
    toolName,
    provider,
    editedFrom,
    parent,
    size,
  }: SaveBase64ImageParams,
  deps: SaveBase64ImageDeps<TFile>,
): Promise<TFile> {
  const retentionExpiryPromise = deps.getRetentionExpiry(req);
  const appConfig = req.config;
  const createId = deps.createId ?? v4;
  const file_id = _file_id ?? createId();
  const { buffer: inputBuffer, type: declaredType } = base64ToBuffer(url);

  const image = size
    ? { ...size, buffer: inputBuffer, bytes: inputBuffer.length, type: declaredType }
    : await prepareGeneratedImage(inputBuffer, {
        setting: resolution ?? appConfig?.fileConfig?.imageGeneration,
        configuredSetting: appConfig?.fileConfig?.imageGeneration,
        endpoint,
        toolName,
        provider,
        parent,
        resize: deps.resizeImageBuffer,
      });
  /** Sharp re-encodes what it resizes, so the bytes being saved are not necessarily in the
   * format the data URL declared: an SVG arrives here and is rasterized to PNG. Kept bytes may
   * be mislabeled by their producer too. The record has to describe the bytes, because
   * `file.type` is handed to providers verbatim as `media_type` (Anthropic), `inlineData.mimeType`
   * (Google), and the `data:` prefix (OpenAI). */
  const type = image.type ?? declaredType;
  const names = generatedImageNames(file_id, _filename, deps.getExtension(type));
  const { filename } = names;
  /** A finished copy can be stored again under its id, by another name but in the same place. */
  const key = size ? `${file_id}${path.extname(filename)}` : names.key;
  const source = deps.getFileStrategy(appConfig, { isImage: true });
  const { saveBuffer } = deps.getStrategyFunctions(source);

  return persistStoredImage({
    req,
    source,
    file_id,
    storageFileName: key,
    buffer: image.buffer,
    saveBuffer,
    retentionExpiryPromise,
    record: {
      type,
      context,
      filename: key,
      originalName: filename,
      ...(editedFrom != null && { metadata: { editedFrom } }),
      bytes: image.bytes,
      width: image.width,
      height: image.height,
      ...getGeneratedFileDeliveryFields({
        mimeType: type,
        context,
        config: appConfig,
        endpoint,
      }),
    },
    getStrategyFunctions: deps.getStrategyFunctions,
    getStorageMetadata: deps.getStorageMetadata,
    createFile: deps.createFile,
    recordExists: deps.recordExists,
    logger: deps.logger,
  });
}
