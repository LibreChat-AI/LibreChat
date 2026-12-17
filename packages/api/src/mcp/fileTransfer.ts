import path from 'node:path';
import { logger } from '@librechat/data-schemas';
import { createHash, randomUUID } from 'node:crypto';
import {
  Constants,
  EModelEndpoint,
  FileContext,
  FileSources,
  AgentCapabilities,
  PermissionTypes,
  fileConfig,
  mergeFileConfig,
  getEndpointFileConfig,
  inferMimeType,
  resolveSandboxFilename,
  resolveMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type {
  TFile,
  TMCPFileTransferConfig,
  TMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type { RetentionExpiry } from '~/files/retention';
import type { StoredUploadRef } from '~/files/orphan';
import type { ServerRequest } from '~/types';
import type * as t from './types';
import { getCodeEnvUploadFilename } from '~/files/code/form';
import { withStoredUploadCleanup } from '~/files/orphan';
import { getStorageMetadata } from '~/storage/metadata';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isCodeFileToolName } from '~/agents/tools';
import { flattenArtifactPath } from '~/utils/files';

const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
const BASE64_WHITESPACE = /[\t\n\f\r ]/g;
const STRICT_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_FILENAME_LENGTH = 120;
const NAME_MAX = 255;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const BINARY_DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/msword',
  'application/rtf',
  'application/epub+zip',
  'application/x-parquet',
  'application/vnd.apache.parquet',
  'message/rfc822',
]);

const BINARY_DOCUMENT_MIME_PREFIXES = [
  'audio/',
  'video/',
  'application/vnd.openxmlformats-officedocument.',
  'application/vnd.oasis.opendocument.',
  'application/vnd.ms-',
];

const ZIP_CONTAINER_MIME_PREFIXES = [
  'application/vnd.openxmlformats-officedocument.',
  'application/vnd.oasis.opendocument.',
];

const MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/x-tar': 'tar',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'application/epub+zip': 'epub',
  'application/x-parquet': 'parquet',
  'application/vnd.apache.parquet': 'parquet',
  'application/json': 'json',
  'application/xml': 'xml',
  'message/rfc822': 'eml',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'text/html': 'html',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'application/octet-stream': 'bin',
};

export type MCPFileTransferMimeDetector = (
  buffer: Buffer,
  returnFileType?: boolean,
) => Promise<{ mime?: string } | undefined>;

export interface MCPFileTransferInput {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  sha256: string;
  serverName: string;
  toolName: string;
  uri?: string;
  conversationId?: string;
  signal?: AbortSignal;
}

export type MCPFileTransferSaver = (input: MCPFileTransferInput) => Promise<TFile>;

export type MCPResourceTransferOutcome =
  | {
      status: 'transferred';
      file: TFile;
      sandboxFilename: string;
      sha256: string;
      bytes: number;
      mimeType: string;
    }
  | {
      status: 'rejected';
      reason: string;
      bytes?: number;
    };

/** Expected policy refusal whose safe message may be reported back to the model. */
export class MCPFileTransferPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MCPFileTransferPolicyError';
  }
}

function flattenLine(value: string): string {
  return value.replace(LINE_BREAKS, ' ').trim();
}

function normalizeMime(mimeType: unknown): string {
  return typeof mimeType === 'string' ? (mimeType.split(';')[0] ?? '').trim().toLowerCase() : '';
}

function isBinaryDocumentMime(mimeType: string): boolean {
  if (!mimeType) {
    return false;
  }
  return (
    BINARY_DOCUMENT_MIME_TYPES.has(mimeType) ||
    BINARY_DOCUMENT_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix))
  );
}

function isZipContainerMime(mimeType: string): boolean {
  return (
    mimeType === 'application/epub+zip' ||
    ZIP_CONTAINER_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix))
  );
}

function isBinaryBuffer(buffer: Buffer): boolean {
  if (buffer.includes(0)) {
    return true;
  }
  try {
    utf8Decoder.decode(buffer);
    return false;
  } catch {
    return true;
  }
}

function sniffBuiltinMime(buffer: Buffer): string | undefined {
  if (
    buffer.byteLength >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  if (
    buffer.byteLength >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  ) {
    return 'application/zip';
  }
  if (buffer.byteLength >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return 'application/gzip';
  }
  return undefined;
}

function estimateBase64Bytes(encoded: string): number {
  let padding = 0;
  if (encoded.endsWith('==')) {
    padding = 2;
  } else if (encoded.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

function extractRawSegment(uri: string | undefined): string {
  if (!uri) {
    return '';
  }
  let rawPath = uri;
  try {
    const parsed = new URL(uri);
    rawPath = parsed.pathname || '';
  } catch {
    rawPath = uri.split(/[?#]/, 1)[0] ?? '';
  }
  const normalized = rawPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function sanitizeLeafFilename(raw: string): string {
  const withoutControl = Array.from(raw, (char) => {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || char === '/' || char === '\\') {
      return '_';
    }
    return char;
  })
    .join('')
    .trim();

  if (!withoutControl || withoutControl === '.' || withoutControl === '..') {
    return '';
  }
  const strippedLeadingDots = withoutControl.replace(/^\.+/, '');
  return strippedLeadingDots || '';
}

function trimFilename(name: string, maxLen: number): string {
  if (name.length <= maxLen) {
    return name;
  }
  const ext = path.posix.extname(name);
  if (ext.length > 0 && ext.length < maxLen - 1) {
    const stem = name.slice(0, maxLen - ext.length);
    return `${stem}${ext}`;
  }
  return name.slice(0, maxLen);
}

function appendDedupSuffix(name: string, counter: number): string {
  const ext = path.posix.extname(name);
  const suffix = `-${counter}`;
  if (ext.length > 0 && ext.length < name.length) {
    const stem = name.slice(0, name.length - ext.length);
    return trimFilename(`${stem}${suffix}${ext}`, MAX_FILENAME_LENGTH);
  }
  return trimFilename(`${name}${suffix}`, MAX_FILENAME_LENGTH);
}

/**
 * Derives a safe, single-segment sandbox filename from an MCP resource URI and MIME type,
 * deduplicating collisions within the same tool response.
 */
export function deriveMCPResourceFilename(
  uri: string | undefined,
  mimeType: string,
  index: number,
  usedNames: Set<string>,
): string {
  const leaf = sanitizeLeafFilename(extractRawSegment(uri));
  let candidate = leaf || `mcp_attachment_${index + 1}`;

  if (!path.posix.extname(candidate)) {
    const extension = MIME_EXTENSIONS[mimeType];
    if (extension) {
      candidate = `${candidate}.${extension}`;
    }
  }

  candidate = trimFilename(candidate, MAX_FILENAME_LENGTH);
  const sandboxSafe = getCodeEnvUploadFilename(resolveSandboxFilename(candidate, mimeType));
  let finalName = trimFilename(sandboxSafe || `mcp_attachment_${index + 1}`, MAX_FILENAME_LENGTH);

  let counter = 2;
  while (usedNames.has(finalName.toLowerCase())) {
    finalName = appendDedupSuffix(sandboxSafe || `mcp_attachment_${index + 1}`, counter);
    counter += 1;
  }
  usedNames.add(finalName.toLowerCase());
  return finalName;
}

function isUiResourceUri(uri: unknown): boolean {
  return typeof uri === 'string' && uri.startsWith('ui://');
}

function isImageResourceMime(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

/**
 * Transfers qualifying embedded MCP binary resources (`resource.blob`) from a tool result
 * into LibreChat file storage and returns per-item outcomes keyed by content index.
 *
 * Non-qualifying items (text, images, `ui://` resources, plain UTF-8 text blobs) are omitted
 * from the returned map so `formatToolContent` handles them with its existing behavior.
 */
export async function transferMCPToolResources({
  result,
  policy,
  serverName,
  toolName,
  saveFile,
  detectFileType,
  signal,
  conversationId,
}: {
  result: t.MCPToolCallResponse;
  policy: TMCPFileTransferPolicy;
  serverName: string;
  toolName: string;
  saveFile: MCPFileTransferSaver;
  detectFileType?: MCPFileTransferMimeDetector;
  signal?: AbortSignal;
  conversationId?: string;
}): Promise<Map<number, MCPResourceTransferOutcome>> {
  const outcomes = new Map<number, MCPResourceTransferOutcome>();
  if (!policy.enabled || result?.isError === true) {
    return outcomes;
  }

  const content = result?.content;
  if (!Array.isArray(content) || content.length === 0) {
    return outcomes;
  }

  const effectiveMaxFileBytes = Math.min(policy.maxFileBytes, policy.maxTotalBytes);
  const allowedMimeSet =
    policy.allowedMimeTypes != null ? new Set(policy.allowedMimeTypes) : undefined;
  const usedNames = new Set<string>();
  let transferredCount = 0;
  let totalTransferredBytes = 0;

  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (!item || item.type !== 'resource') {
      continue;
    }
    const resource = item.resource;
    if (!resource || isUiResourceUri(resource.uri)) {
      continue;
    }
    if ('text' in resource && typeof resource.text === 'string' && resource.text.length > 0) {
      continue;
    }
    if (!('blob' in resource) || typeof resource.blob !== 'string' || resource.blob.length === 0) {
      continue;
    }

    const declaredMime = normalizeMime(resource.mimeType);
    if (isImageResourceMime(declaredMime)) {
      continue;
    }

    const encoded = resource.blob.replace(BASE64_WHITESPACE, '');
    if (encoded.length === 0) {
      continue;
    }
    if (encoded.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(encoded)) {
      outcomes.set(i, {
        status: 'rejected',
        reason: 'invalid base64 encoding',
      });
      continue;
    }

    const estimatedBytes = estimateBase64Bytes(encoded);
    if (estimatedBytes === 0) {
      continue;
    }

    const declaredLooksText =
      declaredMime.startsWith('text/') && !(allowedMimeSet?.has(declaredMime) ?? false);
    if (!declaredLooksText && estimatedBytes > effectiveMaxFileBytes) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `exceeds maxFileBytes limit of ${effectiveMaxFileBytes} bytes`,
        bytes: estimatedBytes,
      });
      continue;
    }
    if (!declaredLooksText && totalTransferredBytes + estimatedBytes > policy.maxTotalBytes) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `exceeds maxTotalBytes limit of ${policy.maxTotalBytes} bytes`,
        bytes: estimatedBytes,
      });
      continue;
    }

    const buffer = Buffer.from(encoded, 'base64');
    if (buffer.byteLength === 0) {
      continue;
    }

    let detectedMime = '';
    if (detectFileType) {
      try {
        detectedMime = normalizeMime((await detectFileType(buffer, true))?.mime);
      } catch (error) {
        logger.debug(
          `[MCP][fileTransfer][${serverName}][${toolName}] MIME detection failed`,
          getSafeErrorMetadata(error),
        );
      }
    }
    if (!detectedMime) {
      detectedMime = sniffBuiltinMime(buffer) ?? '';
    }

    const rawLeaf = sanitizeLeafFilename(extractRawSegment(resource.uri));
    let effectiveMime: string;
    if (detectedMime === 'application/zip' && isZipContainerMime(declaredMime)) {
      effectiveMime = declaredMime;
    } else if (detectedMime) {
      effectiveMime = detectedMime;
    } else if (declaredMime && declaredMime !== 'application/octet-stream') {
      effectiveMime = declaredMime;
    } else {
      effectiveMime =
        normalizeMime(inferMimeType(rawLeaf, declaredMime)) ||
        declaredMime ||
        'application/octet-stream';
    }

    // Leave detected images to the existing image artifact path.
    if (isImageResourceMime(effectiveMime)) {
      continue;
    }

    const explicitlyAllowed =
      allowedMimeSet != null &&
      (allowedMimeSet.has(effectiveMime) ||
        (declaredMime !== '' && !detectedMime && allowedMimeSet.has(declaredMime)));
    const binaryOrDocument =
      isBinaryBuffer(buffer) ||
      isBinaryDocumentMime(effectiveMime) ||
      isBinaryDocumentMime(declaredMime) ||
      explicitlyAllowed;

    if (!binaryOrDocument) {
      continue;
    }

    if (transferredCount >= policy.maxFiles) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `exceeds maxFiles limit of ${policy.maxFiles}`,
        bytes: buffer.byteLength,
      });
      continue;
    }
    if (buffer.byteLength > effectiveMaxFileBytes) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `exceeds maxFileBytes limit of ${effectiveMaxFileBytes} bytes`,
        bytes: buffer.byteLength,
      });
      continue;
    }
    if (totalTransferredBytes + buffer.byteLength > policy.maxTotalBytes) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `exceeds maxTotalBytes limit of ${policy.maxTotalBytes} bytes`,
        bytes: buffer.byteLength,
      });
      continue;
    }

    if (allowedMimeSet != null && !allowedMimeSet.has(effectiveMime)) {
      outcomes.set(i, {
        status: 'rejected',
        reason: `MIME type "${effectiveMime}" is not allowed by fileTransfer policy`,
        bytes: buffer.byteLength,
      });
      continue;
    }

    const filename = deriveMCPResourceFilename(resource.uri, effectiveMime, i, usedNames);
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    signal?.throwIfAborted();
    try {
      const saved = await saveFile({
        buffer,
        filename,
        mimeType: effectiveMime,
        sha256,
        serverName,
        toolName,
        uri: resource.uri ? flattenLine(resource.uri) : undefined,
        conversationId:
          conversationId && conversationId !== Constants.NEW_CONVO ? conversationId : undefined,
        signal,
      });
      transferredCount += 1;
      totalTransferredBytes += buffer.byteLength;
      outcomes.set(i, {
        status: 'transferred',
        file: saved,
        sandboxFilename: saved.filename || filename,
        sha256,
        bytes: buffer.byteLength,
        mimeType: saved.type || effectiveMime,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (error instanceof MCPFileTransferPolicyError) {
        outcomes.set(i, {
          status: 'rejected',
          reason: error.message,
          bytes: buffer.byteLength,
        });
        continue;
      }
      logger.error(
        `[MCP][fileTransfer][${serverName}][${toolName}] Failed to persist binary resource`,
        getSafeErrorMetadata(error),
      );
      outcomes.set(i, {
        status: 'rejected',
        reason: 'failed to persist attachment',
        bytes: buffer.byteLength,
      });
    }
  }

  return outcomes;
}

/** Formats model-visible lines for a transferred or rejected MCP binary resource. */
export function formatMCPTransferOutcome(
  outcome: MCPResourceTransferOutcome,
  sandboxDirectory = '/mnt/data',
): string[] {
  if (outcome.status === 'rejected') {
    const sizePrefix =
      typeof outcome.bytes === 'number' ? `${outcome.bytes} bytes of binary data` : 'binary data';
    return [`Resource Content: ${sizePrefix} (transfer rejected: ${flattenLine(outcome.reason)})`];
  }
  const baseDir = sandboxDirectory.replace(/\/+$/, '') || '/mnt/data';
  return [
    `Resource Content: ${outcome.bytes} bytes transferred for code execution`,
    `Sandbox Path: ${baseDir}/${flattenLine(outcome.sandboxFilename)}`,
    `File ID: ${flattenLine(outcome.file.file_id)}`,
    `SHA-256: ${outcome.sha256}`,
  ];
}

export interface MCPFileTransferStorageDeps {
  req: ServerRequest;
  endpoint?: string;
  endpointType?: EModelEndpoint;
  getFileStrategy: (
    appConfig: ServerRequest['config'],
    options: { isImage?: boolean; context?: FileContext },
  ) => string;
  getStrategyFunctions: (source: string) => {
    saveBuffer?: (params: {
      userId: string;
      buffer: Buffer;
      fileName: string;
      basePath?: string;
      tenantId?: string;
    }) => Promise<string>;
    deleteFile?: (req: never, file: StoredUploadRef) => Promise<unknown>;
  };
  createFile: (data: Record<string, unknown>, disableTTL?: boolean) => Promise<TFile>;
  fileRecordExists: (stored: StoredUploadRef) => Promise<boolean>;
  getRetentionExpiry: (req: ServerRequest) => Promise<RetentionExpiry>;
}

/**
 * Builds the host persistence adapter that stores transferred MCP binary resources in
 * LibreChat's configured file storage and registers them as owned code-execution attachments.
 */
export function createMCPFileTransferSaver({
  req,
  endpoint,
  endpointType,
  getFileStrategy,
  getStrategyFunctions,
  createFile,
  fileRecordExists,
  getRetentionExpiry,
}: MCPFileTransferStorageDeps): MCPFileTransferSaver {
  return async ({
    buffer,
    filename,
    mimeType,
    sha256,
    serverName,
    toolName,
    uri,
    conversationId,
    signal,
  }) => {
    const userId = req.user?.id;
    if (!userId) {
      throw new MCPFileTransferPolicyError('file transfer requires an authenticated user');
    }

    const appConfig = req.config;
    const mergedFileConfig = mergeFileConfig(appConfig?.fileConfig);
    const endpointFileConfig = getEndpointFileConfig({
      fileConfig: mergedFileConfig,
      endpoint: endpoint ?? EModelEndpoint.agents,
      endpointType,
    });
    if (endpointFileConfig?.disabled === true) {
      throw new MCPFileTransferPolicyError('file handling is disabled for this endpoint');
    }
    if (
      endpointFileConfig?.fileSizeLimit != null &&
      endpointFileConfig.fileSizeLimit > 0 &&
      buffer.byteLength > endpointFileConfig.fileSizeLimit
    ) {
      throw new MCPFileTransferPolicyError(
        `exceeds endpoint fileSizeLimit of ${endpointFileConfig.fileSizeLimit} bytes`,
      );
    }
    if (
      endpointFileConfig?.supportedMimeTypes != null &&
      endpointFileConfig.supportedMimeTypes.length > 0 &&
      !fileConfig.checkType(mimeType, endpointFileConfig.supportedMimeTypes)
    ) {
      throw new MCPFileTransferPolicyError(
        `MIME type "${mimeType}" is not supported by endpoint file configuration`,
      );
    }

    const source = getFileStrategy(appConfig, {
      isImage: false,
      context: FileContext.message_attachment,
    });
    const strategy = getStrategyFunctions(source);
    if (!strategy?.saveBuffer) {
      throw new MCPFileTransferPolicyError(
        `storage strategy "${source}" does not support buffer uploads`,
      );
    }

    signal?.throwIfAborted();
    const retentionExpiryPromise = getRetentionExpiry(req);
    const file_id = randomUUID();
    const flatName = flattenArtifactPath(filename, NAME_MAX - file_id.length - 2);
    const storageFileName = `${file_id}__${flatName}`;
    const tenantId = req.user?.tenantId;

    const filepath = await strategy.saveBuffer({
      userId,
      buffer,
      fileName: storageFileName,
      basePath: 'uploads',
      tenantId,
    });

    const storageMetadata = getStorageMetadata({ filepath, source });
    const storedCleanup = {
      req,
      logger,
      recordExists: fileRecordExists,
      resolveDeleteFile: () => getStrategyFunctions(source).deleteFile,
      stored: { file_id, filepath, source, ...storageMetadata },
    };

    return await withStoredUploadCleanup(
      { ...storedCleanup, trackWrite: true },
      async (beginWrite) => {
        const retentionExpiry = await retentionExpiryPromise;
        signal?.throwIfAborted();
        beginWrite();
        return await createFile(
          {
            user: userId,
            ...(tenantId != null ? { tenantId } : {}),
            file_id,
            filepath,
            ...storageMetadata,
            filename,
            originalName: filename,
            bytes: buffer.byteLength,
            type: mimeType,
            source: source as FileSources,
            context: FileContext.message_attachment,
            llmDeliveryPath: 'none',
            ...(conversationId ? { conversationId } : {}),
            ...retentionExpiry,
            metadata: {
              destinationChosen: true,
              codeDestination: true,
              mcpFileTransfer: {
                serverName,
                toolName,
                ...(uri ? { uri } : {}),
                sha256,
              },
            },
          },
          true,
        );
      },
    );
  };
}

export interface ResolvedMCPFileTransferContext {
  fileTransferPolicy: TMCPFileTransferConfig;
  saveMCPFile: MCPFileTransferSaver;
  detectMCPFileType?: MCPFileTransferMimeDetector;
  sandboxDirectory: string;
}

/**
 * Authorizes and constructs the request-scoped MCP file-transfer context at the tool-loading
 * boundary. Returns undefined when disabled, unauthenticated, or when code execution is not
 * available to the requesting user/agent.
 */
export async function resolveMCPFileTransferContext({
  req,
  agentToolKeys,
  runFileSharingActive = false,
  sandboxDirectory = '/mnt/data',
  endpoint,
  endpointType,
  checkCapability,
  checkRunCodePermission,
  getFileStrategy,
  getStrategyFunctions,
  createFile,
  fileRecordExists,
  getRetentionExpiry,
  detectFileType,
}: MCPFileTransferStorageDeps & {
  agentToolKeys: readonly string[];
  runFileSharingActive?: boolean;
  sandboxDirectory?: string;
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
  checkRunCodePermission: () => Promise<boolean>;
  detectFileType?: MCPFileTransferMimeDetector;
}): Promise<ResolvedMCPFileTransferContext | undefined> {
  const fileTransferConfig = req?.config?.mcpSettings?.fileTransfer;
  if (!resolveMCPFileTransferPolicy(fileTransferConfig).enabled) {
    return undefined;
  }
  if (!req?.user?.id) {
    return undefined;
  }
  const hasCodeTool = agentToolKeys.some(isCodeFileToolName);
  if (!hasCodeTool && !runFileSharingActive) {
    return undefined;
  }
  const capabilityEnabled = await checkCapability(req, AgentCapabilities.execute_code);
  if (!capabilityEnabled) {
    return undefined;
  }
  const hasPermission = await checkRunCodePermission();
  if (!hasPermission) {
    return undefined;
  }

  return {
    fileTransferPolicy: fileTransferConfig!,
    saveMCPFile: createMCPFileTransferSaver({
      req,
      endpoint,
      endpointType,
      getFileStrategy,
      getStrategyFunctions,
      createFile,
      fileRecordExists,
      getRetentionExpiry,
    }),
    detectMCPFileType: detectFileType,
    sandboxDirectory,
  };
}

/** Extracts validated persisted MCP file records from a tool artifact. */
export function getMCPFileArtifacts(artifact: unknown): TFile[] {
  if (artifact == null || typeof artifact !== 'object') {
    return [];
  }
  const files = (artifact as { mcp_files?: unknown }).mcp_files;
  if (!Array.isArray(files)) {
    return [];
  }
  return files.filter(
    (entry): entry is TFile =>
      entry != null &&
      typeof entry === 'object' &&
      typeof (entry as { file_id?: unknown }).file_id === 'string' &&
      (entry as { file_id: string }).file_id.length > 0,
  );
}

/** Stamps turn/message ownership onto a persisted MCP file attachment for emission and persistence. */
export function buildMCPFileAttachment(
  file: TFile,
  metadata: {
    messageId?: string;
    toolCallId?: string;
    conversationId?: string;
    ownership?: Record<string, unknown>;
  },
): TFile & { messageId?: string; toolCallId?: string; conversationId?: string } {
  return {
    ...file,
    ...(metadata.ownership ?? {}),
    ...(metadata.messageId != null ? { messageId: metadata.messageId } : {}),
    ...(metadata.toolCallId != null ? { toolCallId: metadata.toolCallId } : {}),
    ...(metadata.conversationId != null ? { conversationId: metadata.conversationId } : {}),
  };
}

/**
 * Queues persisted MCP binary file artifacts for the agent's next code execution call,
 * registers them in `artifactPromises` for message persistence, and emits them to the stream.
 */
export function enqueueMCPFileArtifacts({
  artifact,
  metadata,
  toolCallId,
  ownership,
  getOwnership,
  artifactPromises,
  queueGeneratedFile,
  emit,
}: {
  artifact: unknown;
  metadata: {
    run_id?: string;
    thread_id?: string;
    [key: string]: unknown;
  };
  toolCallId?: string;
  ownership?: Record<string, unknown>;
  getOwnership?: () => Record<string, unknown> | undefined;
  artifactPromises: Array<Promise<unknown>>;
  queueGeneratedFile?: (
    file: Promise<TFile | null | undefined>,
    metadata?: {
      executingAgentId?: unknown;
      agentId?: unknown;
      agent_id?: unknown;
      [key: string]: unknown;
    },
  ) => void;
  emit: (
    fileMetadata: TFile & { messageId?: string; toolCallId?: string; conversationId?: string },
  ) => void;
}): void {
  const mcpFiles = getMCPFileArtifacts(artifact);
  if (mcpFiles.length === 0) {
    return;
  }
  const resolvedOwnership = ownership ?? getOwnership?.();
  for (const file of mcpFiles) {
    queueGeneratedFile?.(Promise.resolve(file), metadata);
    artifactPromises.push(
      (async () => {
        const fileMetadata = buildMCPFileAttachment(file, {
          messageId: metadata.run_id,
          toolCallId,
          conversationId: metadata.thread_id,
          ownership: resolvedOwnership,
        });
        emit(fileMetadata);
        return fileMetadata;
      })().catch((error) => {
        logger.error('Error processing MCP file artifact:', getSafeErrorMetadata(error));
        return null;
      }),
    );
  }
}

/** Fills in the run's thread ID when the request body omits or carries `new` as conversationId. */
export function withMCPConversationId<T extends { conversationId?: string } | undefined>(
  requestBody: T,
  threadId?: string,
): T {
  if (
    !threadId ||
    (requestBody?.conversationId && requestBody.conversationId !== Constants.NEW_CONVO)
  ) {
    return requestBody;
  }
  return { ...(requestBody ?? {}), conversationId: threadId } as T;
}

export { PermissionTypes };
