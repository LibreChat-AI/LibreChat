import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Providers } from '@librechat/agents';
import { logger, createChatExpirationDate } from '@librechat/data-schemas';
import {
  Tools,
  FileContext,
  FileSources,
  EModelEndpoint,
  paramEndpoints,
  mergeFileConfig,
  isSvgMimeType,
  isBedrockDocumentType,
  getEndpointFileConfig,
  normalizeEndpointName,
  isAnthropicTextDocumentType,
  resolveEffectiveUseResponsesApi,
  CHANNEL_INBOUND_MAX_FILES,
  CHANNEL_INBOUND_MAX_FILE_BYTES,
  CHANNEL_INBOUND_MAX_TOTAL_BYTES,
  CHANNEL_INBOUND_MAX_TEXT_FALLBACK_CHARS,
} from 'librechat-data-provider';
import type {
  ChannelInboundFileRef,
  ChannelInboundFileSkipReason,
  ChannelIngestedFile,
  ChannelSkippedFile,
} from 'librechat-data-provider';
import type {
  AppConfig,
  ChannelInboundFileLimits,
  ChannelRunRecord,
} from '@librechat/data-schemas';
import type { StoredUploadRef } from '~/files/orphan';
import {
  readPdfPages,
  validatePdf,
  validateImage,
  validateBedrockDocument,
} from '~/files/validation';
import { FILENAME_SEGMENT_MAX_BYTES, flattenArtifactPath, sanitizeFilename } from '~/utils/files';
import { createRecordExists, withStoredUploadCleanup } from '~/files/orphan';
import { getResponsesApiRouting } from '~/endpoints/config/responses';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { resolveAgentAttachmentLimits } from '~/agents/attachments';
import { getConfiguredFileSizeLimit } from '~/files/encode/utils';
import { getProviderConfig } from '~/endpoints/config/providers';
import { supportsDocumentInput } from '~/files/encode/document';
import { DocumentServiceError } from '~/files/upload/errors';
import { usesVertexAI } from '~/endpoints/anthropic/vertex';
import { getStorageMetadata } from '~/storage/metadata';
import { getRetentionExpiry } from '~/files/retention';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveVision } from '~/endpoints/vision';
import { decodeTextBuffer } from '~/files/decode';
import { sniffImageMimeType } from '~/files/mime';
import { isBinaryBuffer } from '~/skills/binary';
import { sliceStart } from '~/utils/text';

const PDF_MAGIC = '%PDF-';
const INBOUND_IMAGE_EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);
const ALLOWED_TEXT_APPLICATION_MIMES = new Set([
  'application/csv',
  'application/json',
  'application/xml',
  'application/yaml',
  'application/typescript',
  'application/sql',
  'application/x-sh',
  'application/x-python-code',
]);
const TEXT_MIME_ALIASES: Readonly<Record<string, string>> = {
  'application/csv': 'text/csv',
  'text/x-comma-separated-values': 'text/csv',
  'text/comma-separated-values': 'text/csv',
  'text/x-markdown': 'text/markdown',
  'text/md': 'text/markdown',
  'application/x-yaml': 'application/yaml',
  'text/x-yaml': 'application/yaml',
  'text/yaml': 'application/yaml',
  'application/javascript': 'text/javascript',
};
const TEXT_EXTENSIONS_TO_MIME: Readonly<Record<string, string>> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'text/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'application/typescript',
  tsx: 'application/typescript',
  py: 'text/x-python',
  rb: 'text/x-ruby',
  java: 'text/x-java',
  c: 'text/x-c',
  h: 'text/x-h',
  cpp: 'text/x-c++',
  cs: 'text/x-csharp',
  go: 'text/plain',
  rs: 'text/plain',
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  sql: 'application/sql',
  toml: 'text/plain',
  ini: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
};

export interface ChannelInboundAgent {
  id: string;
  provider?: string | null;
  model?: string | null;
  text_only?: boolean | null;
  tools?: string[] | null;
  model_parameters?: {
    model?: string | null;
    useResponsesApi?: boolean | null;
    web_search?: boolean | null;
  } | null;
}

export interface ChannelInboundStorageStrategy {
  saveBuffer?: (params: {
    userId: string;
    buffer: Buffer;
    fileName: string;
    basePath?: string;
    tenantId?: string;
  }) => Promise<string | null>;
  deleteFile?: (req: never, file: StoredUploadRef) => Promise<unknown>;
}

export interface ChannelInboundFileRecordInput {
  user: string;
  tenantId?: string;
  file_id: string;
  filepath: string;
  storageKey?: string;
  storageRegion?: string;
  filename: string;
  bytes: number;
  type: string;
  source: FileSources;
  context: FileContext;
  expiredAt?: Date | null;
}

export interface ChannelInboundFileDependencies {
  getConfig: (run: ChannelRunRecord) => Promise<AppConfig | undefined>;
  getAgent: (agentId: string) => Promise<ChannelInboundAgent | null>;
  getStrategyFunctions: (source: FileSources) => ChannelInboundStorageStrategy | undefined;
  createFile: (
    data: ChannelInboundFileRecordInput,
    disableTTL?: boolean,
  ) => Promise<{ file_id?: string } | null>;
  deleteFile?: (fileId: string) => Promise<unknown>;
  findFileById?: (fileId: string) => Promise<unknown>;
  createExpirationDate?: (
    interfaceConfig?: AppConfig['interfaceConfig'],
    isTemporary?: boolean,
  ) => Date;
}

export type ChannelInboundFileIngestResult =
  | {
      status: 'ingested';
      file: ChannelIngestedFile;
      limits?: ChannelInboundFileLimits;
      cleanup?: () => Promise<void>;
    }
  | { status: 'skipped'; skipped: ChannelSkippedFile };

export interface ChannelInboundFileService {
  ingest(
    run: ChannelRunRecord,
    ref: ChannelInboundFileRef,
    buffer: Buffer,
  ): Promise<ChannelInboundFileIngestResult>;
}

function normalizeMime(raw: string): string {
  return raw.split(';', 1)[0].trim().toLowerCase();
}

function displayFilename(raw: string): string {
  const leaf = basename(raw.replace(/\\/g, '/'))
    .replace(/[\p{Cc}\p{Cf}]+/gu, '')
    .trim()
    .slice(0, 180);
  return leaf || 'attachment';
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** Whether a PDF has pages. One that nobody could look at in time goes to the provider, as in a chat. */
async function isReadable(buffer: Buffer, appConfig: AppConfig): Promise<boolean> {
  try {
    return !!(await readPdfPages(buffer, appConfig.fileConfig?.pdfPageCount));
  } catch (error) {
    if (error instanceof DocumentServiceError) {
      return true;
    }
    throw error;
  }
}

function skipResult(
  ref: ChannelInboundFileRef,
  filename: string,
  reason: ChannelInboundFileSkipReason,
): ChannelInboundFileIngestResult {
  return {
    status: 'skipped',
    skipped: {
      externalFileId: ref.externalFileId,
      filename,
      reason,
    },
  };
}

function resolveTextMime(reported: string, filename: string, mode?: string): string | null {
  const aliased = TEXT_MIME_ALIASES[reported] ?? reported;
  if (aliased.startsWith('text/') || ALLOWED_TEXT_APPLICATION_MIMES.has(aliased)) {
    return aliased;
  }
  const extMime = TEXT_EXTENSIONS_TO_MIME[fileExtension(filename)];
  if ((!reported || reported === 'application/octet-stream') && extMime) {
    return extMime;
  }
  if (mode === 'snippet') {
    return extMime ?? 'text/plain';
  }
  return null;
}

const GOOGLE_TEXT_DOCUMENT_MIMES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/html',
  'text/xml',
  'text/css',
  'text/javascript',
  'application/json',
]);

function supportsNativeTextDocument(
  provider: string,
  mimeType: string,
  useResponsesApi?: boolean | null,
): boolean {
  if (!supportsDocumentInput(provider, useResponsesApi)) return false;
  if (provider === Providers.ANTHROPIC) return isAnthropicTextDocumentType(mimeType);
  if (provider === Providers.BEDROCK) return isBedrockDocumentType(mimeType);
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    return GOOGLE_TEXT_DOCUMENT_MIMES.has(mimeType);
  }
  return false;
}

function sanitizeXmlAttr(value: string): string {
  return value.replace(/[\r\n"<>]+/g, ' ').trim();
}

/** Escapes boundary tags inside untrusted Slack attachment text before clamping to budget. */
export function formatInlineSlackFile(filename: string, mediaType: string, text: string): string {
  const neutralized = text.replace(/<(\/?slack_file\b)/gi, '&lt;$1');
  const truncated = neutralized.length > CHANNEL_INBOUND_MAX_TEXT_FALLBACK_CHARS;
  const body = truncated
    ? `${sliceStart(neutralized, CHANNEL_INBOUND_MAX_TEXT_FALLBACK_CHARS)}\n[Truncated after ${CHANNEL_INBOUND_MAX_TEXT_FALLBACK_CHARS} characters]`
    : neutralized;
  const safeName = sanitizeXmlAttr(filename) || 'attachment';
  const safeType = sanitizeXmlAttr(mediaType) || 'text/plain';
  return `<slack_file name="${safeName}" type="${safeType}">\n${body}\n</slack_file>`;
}

function resolveStorageSource(appConfig: AppConfig, kind: 'image' | 'document'): FileSources {
  const strategies = appConfig.fileStrategies;
  const selected =
    (kind === 'image' ? strategies?.image : strategies?.document) ??
    strategies?.default ??
    appConfig.fileStrategy ??
    FileSources.local;
  return selected as FileSources;
}

function isSizeValidationError(error?: string): boolean {
  return typeof error === 'string' && /exceeds.*limit/i.test(error);
}

/** Validates, bounds, and persists inbound Slack files into LibreChat's owned file pipeline. */
export function createChannelInboundFileService(
  deps: ChannelInboundFileDependencies,
): ChannelInboundFileService {
  async function storeOwnedFile(params: {
    run: ChannelRunRecord;
    appConfig: AppConfig;
    buffer: Buffer;
    filename: string;
    mediaType: string;
    kind: 'image' | 'document';
  }): Promise<{ fileId: string; cleanup: () => Promise<void> } | null> {
    const { run, appConfig, buffer, filename, mediaType, kind } = params;
    const source = resolveStorageSource(appConfig, kind);
    const strategy = deps.getStrategyFunctions(source);
    if (!strategy?.saveBuffer) {
      return null;
    }
    const tenantId = run.tenantId === '_' ? undefined : run.tenantId || undefined;
    const fileId = randomUUID();
    const safeLeaf = sanitizeFilename(filename.replace(/\\/g, '/'));
    const storageExtension = kind === 'image' ? INBOUND_IMAGE_EXTENSIONS.get(mediaType) : undefined;
    const untrustedExtension = storageExtension == null ? '' : fileExtension(safeLeaf);
    const stem = untrustedExtension
      ? safeLeaf.slice(0, -(untrustedExtension.length + 1))
      : safeLeaf;
    const storageLeaf = storageExtension == null ? stem : `${stem}.${storageExtension}`;
    const flatName = flattenArtifactPath(
      storageLeaf,
      FILENAME_SEGMENT_MAX_BYTES - fileId.length - 2,
    );
    const storageFileName = `${fileId}__${flatName}`;
    const retentionExpiry = await getRetentionExpiry(
      {
        user: { id: run.principal.userId, tenantId },
        config: { interfaceConfig: appConfig.interfaceConfig },
      },
      {
        getConvo: async () => null,
        createExpirationDate: deps.createExpirationDate ?? createChatExpirationDate,
        logger,
      },
    );
    const filepath = await strategy.saveBuffer({
      userId: run.principal.userId,
      buffer,
      fileName: storageFileName,
      basePath: kind === 'image' ? 'images' : 'uploads',
      tenantId,
    });
    if (!filepath) {
      throw new Error('Failed to persist inbound channel file');
    }
    const storageMetadata = getStorageMetadata({ filepath, source });
    const recordExists = deps.findFileById
      ? createRecordExists(deps.findFileById)
      : async () => false;
    const reqContext = {
      user: { id: run.principal.userId, tenantId },
      config: appConfig,
    } as { user: { id: string; tenantId?: string }; config: AppConfig };
    const storedRef: StoredUploadRef = {
      file_id: fileId,
      filepath,
      source,
      user: run.principal.userId,
      tenantId,
      ...storageMetadata,
    };
    const saved = await withStoredUploadCleanup(
      {
        req: reqContext,
        logger,
        recordExists,
        resolveDeleteFile: () => strategy.deleteFile,
        stored: storedRef,
        trackWrite: true,
      },
      async (beginWrite) => {
        beginWrite();
        const record = await deps.createFile(
          {
            user: run.principal.userId,
            ...(tenantId != null ? { tenantId } : {}),
            file_id: fileId,
            filepath,
            ...storageMetadata,
            filename,
            bytes: buffer.length,
            type: mediaType,
            source,
            context: FileContext.message_attachment,
            ...retentionExpiry,
          },
          true,
        );
        if (!record) {
          throw new Error('Failed to create inbound channel file record');
        }
        return record;
      },
    );
    const persistedFileId = saved.file_id ?? fileId;
    const cleanup = async (): Promise<void> => {
      try {
        await deps.deleteFile?.(persistedFileId);
      } catch (error) {
        logger.warn(
          '[ChannelInboundFiles] Failed to remove superseded file record',
          getSafeErrorMetadata(error),
        );
      }
      try {
        await strategy.deleteFile?.(reqContext as never, {
          ...storedRef,
          file_id: persistedFileId,
        });
      } catch (error) {
        logger.warn(
          '[ChannelInboundFiles] Failed to remove superseded file blob',
          getSafeErrorMetadata(error),
        );
      }
    };
    return { fileId: persistedFileId, cleanup };
  }

  return {
    async ingest(run, ref, buffer) {
      const filename = displayFilename(ref.filename);
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return skipResult(ref, filename, 'invalid_content');
      }
      if (buffer.length > CHANNEL_INBOUND_MAX_FILE_BYTES) {
        return skipResult(ref, filename, 'too_large');
      }
      const [appConfig, agent] = await Promise.all([
        deps.getConfig(run),
        deps.getAgent(run.agentId),
      ]);
      if (!appConfig || !agent?.provider) {
        return skipResult(ref, filename, 'files_disabled');
      }

      const endpoint = agent.provider;
      let provider = endpoint;
      let customEndpointConfig: ReturnType<typeof getProviderConfig>['customEndpointConfig'];
      try {
        const resolved = getProviderConfig({ provider: endpoint, appConfig });
        provider = resolved.overrideProvider;
        customEndpointConfig = resolved.customEndpointConfig;
      } catch {
        customEndpointConfig = !paramEndpoints.has(endpoint)
          ? appConfig.endpoints?.custom?.find(
              (item) => normalizeEndpointName(item.name ?? '') === normalizeEndpointName(endpoint),
            )
          : undefined;
      }
      const isCustom = Boolean(customEndpointConfig) || !paramEndpoints.has(endpoint);
      const endpointType = isCustom ? EModelEndpoint.custom : undefined;
      const model = agent.model_parameters?.model ?? agent.model ?? undefined;
      const webSearch =
        agent.model_parameters?.web_search === true ||
        agent.tools?.includes(Tools.web_search) === true;
      const useResponsesApi =
        provider === EModelEndpoint.azureOpenAI
          ? resolveEffectiveUseResponsesApi({
              endpoint: EModelEndpoint.azureOpenAI,
              model,
              value: agent.model_parameters?.useResponsesApi,
              routing: getResponsesApiRouting(appConfig, EModelEndpoint.azureOpenAI),
              webSearch,
            }) === true
          : agent.model_parameters?.useResponsesApi === true;
      const mergedFileConfig = mergeFileConfig(appConfig.fileConfig);
      const endpointFileConfig = getEndpointFileConfig({
        fileConfig: mergedFileConfig,
        endpoint,
        endpointType,
      });

      if (endpointFileConfig.disabled === true) {
        return skipResult(ref, filename, 'files_disabled');
      }

      const existing = run.inboundFiles?.ingested ?? [];
      const consumedBytes = existing.reduce((sum, item) => sum + item.bytes, 0);
      const aggregateLimits = resolveAgentAttachmentLimits({
        fileConfig: appConfig.fileConfig,
        endpoint,
        endpointType,
      });
      const maxFiles = Math.min(
        CHANNEL_INBOUND_MAX_FILES,
        aggregateLimits.fileLimit != null && aggregateLimits.fileLimit > 0
          ? aggregateLimits.fileLimit
          : CHANNEL_INBOUND_MAX_FILES,
      );
      if (existing.length >= maxFiles) {
        return skipResult(ref, filename, 'total_limit');
      }
      const serverSizeLimit = mergedFileConfig.serverFileSizeLimit;
      const endpointSizeLimit = endpointFileConfig.fileSizeLimit;
      const maxFileBytes = Math.min(
        CHANNEL_INBOUND_MAX_FILE_BYTES,
        serverSizeLimit != null && serverSizeLimit > 0
          ? serverSizeLimit
          : CHANNEL_INBOUND_MAX_FILE_BYTES,
        endpointSizeLimit != null && endpointSizeLimit > 0
          ? endpointSizeLimit
          : CHANNEL_INBOUND_MAX_FILE_BYTES,
      );
      if (buffer.length > maxFileBytes) {
        return skipResult(ref, filename, 'too_large');
      }
      const endpointTotalLimit = endpointFileConfig.totalSizeLimit;
      const maxTotalBytes = Math.min(
        CHANNEL_INBOUND_MAX_TOTAL_BYTES,
        endpointTotalLimit != null && endpointTotalLimit > 0
          ? endpointTotalLimit
          : CHANNEL_INBOUND_MAX_TOTAL_BYTES,
        aggregateLimits.totalSizeLimit != null && aggregateLimits.totalSizeLimit > 0
          ? aggregateLimits.totalSizeLimit
          : CHANNEL_INBOUND_MAX_TOTAL_BYTES,
      );
      if (consumedBytes + buffer.length > maxTotalBytes) {
        return skipResult(ref, filename, 'total_limit');
      }

      const reported = normalizeMime(ref.mediaType);
      if (isSvgMimeType(reported)) {
        return skipResult(ref, filename, 'unsupported_type');
      }

      const sniffedImage = sniffImageMimeType(buffer);
      const hasPdfMagic =
        buffer.length >= PDF_MAGIC.length &&
        buffer.subarray(0, PDF_MAGIC.length).toString('latin1') === PDF_MAGIC;

      const explicitFileSizeLimit = getConfiguredFileSizeLimit(
        { config: appConfig },
        { provider: provider as Providers, endpoint, explicit: true },
      );

      const allowsMime = (mimeType: string, bytes: number): boolean =>
        filterFilesByEndpointRuntimeConfig(appConfig, {
          files: [{ bytes, type: mimeType }],
          endpoint,
          endpointType,
          skipTotalSizeLimit: true,
        }).length === 1;

      const declaredImage = reported.startsWith('image/');
      const inferredImage =
        (!reported || reported === 'application/octet-stream') && sniffedImage != null;
      if (declaredImage || inferredImage) {
        if (!sniffedImage) {
          return skipResult(ref, filename, 'invalid_content');
        }
        if (!INBOUND_IMAGE_EXTENSIONS.has(sniffedImage)) {
          return skipResult(ref, filename, 'unsupported_type');
        }
        if (!allowsMime(sniffedImage, buffer.length)) {
          return skipResult(ref, filename, 'unsupported_type');
        }
        const vision = resolveVision({
          appConfig,
          endpoint,
          model,
          customEndpointConfig,
          textOnly: agent.text_only ?? undefined,
        });
        if (vision === false) {
          return skipResult(ref, filename, 'vision_disabled');
        }
        const validation = await validateImage(
          buffer,
          buffer.length,
          provider,
          explicitFileSizeLimit,
          {
            endpoint,
            vertex:
              endpoint === EModelEndpoint.anthropic &&
              usesVertexAI(appConfig.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig),
          },
        );
        if (!validation.isValid) {
          return skipResult(
            ref,
            filename,
            isSizeValidationError(validation.error) ? 'too_large' : 'invalid_content',
          );
        }
        const stored = await storeOwnedFile({
          run,
          appConfig,
          buffer,
          filename,
          mediaType: sniffedImage,
          kind: 'image',
        });
        if (!stored) {
          return skipResult(ref, filename, 'files_disabled');
        }
        return {
          status: 'ingested',
          file: {
            externalFileId: ref.externalFileId,
            filename,
            mediaType: sniffedImage,
            bytes: buffer.length,
            kind: 'image',
            fileId: stored.fileId,
          },
          limits: { maxFiles, maxTotalBytes },
          cleanup: stored.cleanup,
        };
      }

      const declaredPdf =
        reported === 'application/pdf' ||
        ((!reported || reported === 'application/octet-stream') &&
          (hasPdfMagic || fileExtension(filename) === 'pdf'));
      if (declaredPdf) {
        if (!hasPdfMagic) {
          return skipResult(ref, filename, 'invalid_content');
        }
        if (!allowsMime('application/pdf', buffer.length)) {
          return skipResult(ref, filename, 'unsupported_type');
        }
        if (!supportsDocumentInput(provider, useResponsesApi)) {
          return skipResult(ref, filename, 'document_unsupported');
        }
        const validation = await validatePdf(
          buffer,
          buffer.length,
          provider as Providers,
          explicitFileSizeLimit,
          model,
          appConfig.fileConfig?.pdfPageCount,
          {
            endpoint,
            vertex:
              endpoint === EModelEndpoint.anthropic &&
              usesVertexAI(appConfig.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig),
          },
        );
        if (!validation.isValid) {
          return skipResult(
            ref,
            filename,
            isSizeValidationError(validation.error) ? 'too_large' : 'invalid_content',
          );
        }
        if (!validation.pageCount && !(await isReadable(buffer, appConfig))) {
          return skipResult(ref, filename, 'invalid_content');
        }
        const stored = await storeOwnedFile({
          run,
          appConfig,
          buffer,
          filename,
          mediaType: 'application/pdf',
          kind: 'document',
        });
        if (!stored) {
          return skipResult(ref, filename, 'files_disabled');
        }
        return {
          status: 'ingested',
          file: {
            externalFileId: ref.externalFileId,
            filename,
            mediaType: 'application/pdf',
            bytes: buffer.length,
            kind: 'document',
            fileId: stored.fileId,
          },
          limits: { maxFiles, maxTotalBytes },
          cleanup: stored.cleanup,
        };
      }

      const textMime = resolveTextMime(reported, filename, ref.mode);
      if (textMime) {
        if (sniffedImage || hasPdfMagic) {
          return skipResult(ref, filename, 'invalid_content');
        }
        if (!allowsMime(textMime, buffer.length)) {
          return skipResult(ref, filename, 'unsupported_type');
        }
        let decoded: string;
        try {
          decoded = decodeTextBuffer(buffer, {
            allowWindows1252: appConfig.fileConfig?.text?.allowWindows1252Fallback ?? true,
          });
        } catch {
          return skipResult(ref, filename, 'invalid_content');
        }
        const utf8Buffer = Buffer.from(decoded, 'utf8');
        if (isBinaryBuffer(utf8Buffer)) {
          return skipResult(ref, filename, 'invalid_content');
        }
        if (supportsNativeTextDocument(provider, textMime, useResponsesApi)) {
          if (utf8Buffer.length > maxFileBytes) {
            return skipResult(ref, filename, 'too_large');
          }
          if (consumedBytes + utf8Buffer.length > maxTotalBytes) {
            return skipResult(ref, filename, 'total_limit');
          }
          if (provider === Providers.BEDROCK) {
            const bedrockValidation = await validateBedrockDocument(
              utf8Buffer.length,
              textMime,
              utf8Buffer,
              explicitFileSizeLimit,
              model,
            );
            if (!bedrockValidation.isValid) {
              return skipResult(
                ref,
                filename,
                isSizeValidationError(bedrockValidation.error) ? 'too_large' : 'invalid_content',
              );
            }
          }
          const stored = await storeOwnedFile({
            run,
            appConfig,
            buffer: utf8Buffer,
            filename,
            mediaType: textMime,
            kind: 'document',
          });
          if (!stored) {
            return skipResult(ref, filename, 'files_disabled');
          }
          return {
            status: 'ingested',
            file: {
              externalFileId: ref.externalFileId,
              filename,
              mediaType: textMime,
              bytes: utf8Buffer.length,
              kind: 'document',
              fileId: stored.fileId,
            },
            limits: { maxFiles, maxTotalBytes },
            cleanup: stored.cleanup,
          };
        }
        const inlineText = formatInlineSlackFile(filename, textMime, decoded);
        const { contextCharLimit } = aggregateLimits;
        if (
          contextCharLimit != null &&
          contextCharLimit > 0 &&
          existing.reduce((sum, item) => sum + (item.inlineText?.length ?? 0), inlineText.length) >
            contextCharLimit
        ) {
          return skipResult(ref, filename, 'total_limit');
        }
        return {
          status: 'ingested',
          file: {
            externalFileId: ref.externalFileId,
            filename,
            mediaType: textMime,
            bytes: buffer.length,
            kind: 'text',
            inlineText,
          },
          limits: { maxFiles, maxTotalBytes, contextCharLimit },
        };
      }

      return skipResult(ref, filename, 'unsupported_type');
    },
  };
}
