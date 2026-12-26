import path from 'node:path';
import { logger } from '@librechat/data-schemas';
import { createHash, randomUUID } from 'node:crypto';
import {
  A2A_DROPPED_FILE_TYPE,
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
  A2ADroppedFile,
  A2ADroppedFileReason,
  TFile,
  TMCPFileTransferConfig,
  TMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type { ProvisionToolContext } from '~/files/code/queued';
import type { CodeExecutionContext } from '~/agents/execution';
import type { RetentionExpiry } from '~/files/retention';
import type { StoredUploadRef } from '~/files/orphan';
import type { ServerRequest } from '~/types';
import type * as t from './types';
import { releaseCodeFileDestination, reserveCodeFileDestination } from '~/files/code/queued';
import { CODE_FILE_CONTEXT_ROOTS, getCodeFileLocation } from '~/files/code/priming';
import { FILENAME_SEGMENT_MAX_BYTES, flattenArtifactPath } from '~/utils/files';
import { createRecordExists, withStoredUploadCleanup } from '~/files/orphan';
import { checkToolRolePermission } from '~/tools/rolePermissions';
import { getCodeEnvUploadFilename } from '~/files/code/form';
import { getStorageMetadata } from '~/storage/metadata';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isCodeFileToolName } from '~/agents/tools';

const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
const BASE64_WHITESPACE = /[\t\n\f\r ]/g;
const BASE64_STREAM_CHUNK_CHARS = 65_536;
const MAX_FILENAME_LENGTH = 120;
const NAME_MAX = 255;

async function detectBufferMime(
  buffer: Buffer,
  detectFileType: MCPFileTransferMimeDetector | undefined,
  serverName: string,
  toolName: string,
): Promise<string> {
  if (detectFileType) {
    try {
      const detected = normalizeMime((await detectFileType(buffer, true))?.mime);
      if (detected) {
        return detected;
      }
    } catch (error) {
      logger.debug(
        `[MCP][fileTransfer][${serverName}][${toolName}] MIME detection failed`,
        getSafeErrorMetadata(error),
      );
    }
  }
  return sniffBuiltinMime(buffer) ?? '';
}

function resolveEffectiveMime(detectedMime: string, declaredMime: string, rawLeaf: string): string {
  if (detectedMime === 'application/zip' && isZipContainerMime(declaredMime)) {
    return declaredMime;
  }
  if (detectedMime) {
    return detectedMime;
  }
  if (declaredMime && declaredMime !== 'application/octet-stream') {
    return declaredMime;
  }
  return (
    normalizeMime(inferMimeType(rawLeaf, declaredMime)) ||
    declaredMime ||
    'application/octet-stream'
  );
}

/**
 * Classifies an oversized base64 resource in bounded 64 KiB chunks so plain UTF-8 text blobs
 * (e.g. application/json) and image blobs keep their existing handling without allocating
 * the full decoded buffer for oversized binary payloads.
 */
async function classifyOversizedEncodedBlob({
  encoded,
  declaredMime,
  rawLeaf,
  allowedMimeSet,
  detectFileType,
  serverName,
  toolName,
}: {
  encoded: string;
  declaredMime: string;
  rawLeaf: string;
  allowedMimeSet?: ReadonlySet<string>;
  detectFileType?: MCPFileTransferMimeDetector;
  serverName: string;
  toolName: string;
}): Promise<'image' | 'text' | 'binary'> {
  const firstChunk = Buffer.from(encoded.slice(0, BASE64_STREAM_CHUNK_CHARS), 'base64');
  const detectedMime = await detectBufferMime(firstChunk, detectFileType, serverName, toolName);
  const effectiveMime = resolveEffectiveMime(detectedMime, declaredMime, rawLeaf);
  if (isImageResourceMime(effectiveMime)) {
    return 'image';
  }
  const explicitlyAllowed =
    allowedMimeSet != null &&
    (allowedMimeSet.has(effectiveMime) ||
      (declaredMime !== '' && !detectedMime && allowedMimeSet.has(declaredMime)));
  if (
    isBinaryDocumentMime(effectiveMime) ||
    isBinaryDocumentMime(declaredMime) ||
    explicitlyAllowed
  ) {
    return 'binary';
  }

  const streamDecoder = new TextDecoder('utf-8', { fatal: true });
  for (let offset = 0; offset < encoded.length; offset += BASE64_STREAM_CHUNK_CHARS) {
    const chunk =
      offset === 0
        ? firstChunk
        : Buffer.from(encoded.slice(offset, offset + BASE64_STREAM_CHUNK_CHARS), 'base64');
    if (chunk.includes(0)) {
      return 'binary';
    }
    try {
      streamDecoder.decode(chunk, { stream: true });
    } catch {
      return 'binary';
    }
  }
  try {
    streamDecoder.decode();
    return 'text';
  } catch {
    return 'binary';
  }
}

function isBase64DataChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f
  );
}

/** Validates standard base64 in O(n) time and O(1) stack so multi-megabyte blobs cannot overflow RegExp recursion. */
function isValidStrictBase64(encoded: string): boolean {
  const len = encoded.length;
  if (len === 0 || len % 4 !== 0) {
    return false;
  }
  let dataEnd = len;
  if (encoded.charCodeAt(len - 1) === 0x3d) {
    dataEnd -= 1;
    if (encoded.charCodeAt(len - 2) === 0x3d) {
      dataEnd -= 1;
    }
  }
  for (let i = 0; i < dataEnd; i++) {
    if (!isBase64DataChar(encoded.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

/** Normalizes a persisted Mongoose lean record into a wire-format TFile with string user/_id fields. */
function normalizePersistedFile(file: Record<string, unknown>): TFile {
  const { _id, user, ...fields } = file;
  return {
    ...fields,
    ...(user != null ? { user: typeof user === 'string' ? user : String(user) } : {}),
    ...(_id != null ? { _id: typeof _id === 'string' ? _id : String(_id) } : {}),
  } as TFile;
}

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

export type MCPFileDestinationResolver = (file: TFile) => string;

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

export type MCPFileTransferPolicyCode =
  | 'auth_required'
  | 'disabled'
  | 'file_size_limit'
  | 'mime_type'
  | 'storage_unsupported'
  | 'total_size_limit';

/** Expected policy refusal whose safe message may be reported back to the model. */
export class MCPFileTransferPolicyError extends Error {
  public readonly code: MCPFileTransferPolicyCode | undefined;

  constructor(message: string, code?: MCPFileTransferPolicyCode) {
    super(message);
    this.name = 'MCPFileTransferPolicyError';
    this.code = code;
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

function truncateCodePoints(value: string, maxChars: number, maxBytes: number): string {
  if (maxChars <= 0 || maxBytes <= 0) {
    return '';
  }
  let chars = 0;
  let bytes = 0;
  let result = '';
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (chars + char.length > maxChars || bytes + charBytes > maxBytes) {
      break;
    }
    result += char;
    chars += char.length;
    bytes += charBytes;
  }
  return result;
}

function trimFilename(name: string, maxLen: number, maxBytes = FILENAME_SEGMENT_MAX_BYTES): string {
  if (name.length <= maxLen && Buffer.byteLength(name, 'utf8') <= maxBytes) {
    return name;
  }
  const ext = path.posix.extname(name);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 0 && ext.length < maxLen - 1 && extBytes < maxBytes - 1) {
    const stem = truncateCodePoints(
      name.slice(0, name.length - ext.length),
      maxLen - ext.length,
      maxBytes - extBytes,
    );
    if (stem.length > 0) {
      return `${stem}${ext}`;
    }
  }
  return truncateCodePoints(name, maxLen, maxBytes);
}

function appendDedupSuffix(name: string, counter: number): string {
  const ext = path.posix.extname(name);
  const suffix = `-${counter}`;
  const extBytes = Buffer.byteLength(ext, 'utf8');
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (
    ext.length > 0 &&
    ext.length < name.length &&
    ext.length + suffix.length < MAX_FILENAME_LENGTH &&
    extBytes + suffixBytes < FILENAME_SEGMENT_MAX_BYTES
  ) {
    const stem = truncateCodePoints(
      name.slice(0, name.length - ext.length),
      MAX_FILENAME_LENGTH - ext.length - suffix.length,
      FILENAME_SEGMENT_MAX_BYTES - extBytes - suffixBytes,
    );
    return `${stem}${suffix}${ext}`;
  }
  const base = truncateCodePoints(
    name,
    Math.max(0, MAX_FILENAME_LENGTH - suffix.length),
    Math.max(0, FILENAME_SEGMENT_MAX_BYTES - suffixBytes),
  );
  return `${base}${suffix}`;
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
  reserveDestination,
  signal,
  conversationId,
}: {
  result: t.MCPToolCallResponse;
  policy: TMCPFileTransferPolicy;
  serverName: string;
  toolName: string;
  saveFile: MCPFileTransferSaver;
  detectFileType?: MCPFileTransferMimeDetector;
  reserveDestination?: MCPFileDestinationResolver;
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
    if (!isValidStrictBase64(encoded)) {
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

    const rawLeaf = sanitizeLeafFilename(extractRawSegment(resource.uri));
    const exceedsFileLimit = estimatedBytes > effectiveMaxFileBytes;
    const exceedsTotalLimit = totalTransferredBytes + estimatedBytes > policy.maxTotalBytes;
    if (exceedsFileLimit || exceedsTotalLimit) {
      const classification = await classifyOversizedEncodedBlob({
        encoded,
        declaredMime,
        rawLeaf,
        allowedMimeSet,
        detectFileType,
        serverName,
        toolName,
      });
      if (classification !== 'binary') {
        continue;
      }
      outcomes.set(i, {
        status: 'rejected',
        reason: exceedsFileLimit
          ? `exceeds maxFileBytes limit of ${effectiveMaxFileBytes} bytes`
          : `exceeds maxTotalBytes limit of ${policy.maxTotalBytes} bytes`,
        bytes: estimatedBytes,
      });
      continue;
    }

    const buffer = Buffer.from(encoded, 'base64');
    if (buffer.byteLength === 0) {
      continue;
    }

    const detectedMime = await detectBufferMime(buffer, detectFileType, serverName, toolName);
    const effectiveMime = resolveEffectiveMime(detectedMime, declaredMime, rawLeaf);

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
      const persistedDestination = saved.metadata?.mcpFileTransfer?.sandboxFilename;
      let sandboxFilename: string;
      if (typeof persistedDestination === 'string' && persistedDestination.length > 0) {
        sandboxFilename = persistedDestination;
      } else if (reserveDestination) {
        sandboxFilename = reserveDestination(saved);
      } else {
        sandboxFilename = saved.filename || filename;
      }
      transferredCount += 1;
      totalTransferredBytes += buffer.byteLength;
      outcomes.set(i, {
        status: 'transferred',
        file: saved,
        sandboxFilename,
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

export type MCPProvisionContext = ProvisionToolContext & {
  codeExecutionContext?: ProvisionToolContext['codeExecutionContext'] &
    Pick<CodeExecutionContext, 'environmentType' | 'codeWorkspace'>;
};

const reservedTransferBytesByContext = new WeakMap<ProvisionToolContext, Map<string, number>>();

function getExistingProvisionBytes(context: ProvisionToolContext): number {
  const seen = new Map<string, number>();
  for (const file of context.tool_resources?.execute_code?.files ?? []) {
    if (file?.file_id && typeof file.bytes === 'number' && file.bytes > 0) {
      seen.set(file.file_id, file.bytes);
    }
  }
  for (const file of context.provisionState?.codeEnvFiles ?? []) {
    if (
      file?.file_id &&
      typeof file.bytes === 'number' &&
      file.bytes > 0 &&
      !seen.has(file.file_id)
    ) {
      seen.set(file.file_id, file.bytes);
    }
  }
  const pending = reservedTransferBytesByContext.get(context);
  if (pending) {
    for (const [id, bytes] of pending) {
      if (!seen.has(id) && bytes > 0) {
        seen.set(id, bytes);
      }
    }
  }
  let total = 0;
  for (const bytes of seen.values()) {
    total += bytes;
  }
  return total;
}

export interface MCPFileTransferStorageDeps {
  req: ServerRequest;
  endpoint?: string;
  endpointType?: EModelEndpoint;
  provisionContext?: MCPProvisionContext;
  reserveDestination?: MCPFileDestinationResolver;
  releaseDestination?: (fileId: string) => void;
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
  createFile: (
    data: Record<string, unknown>,
    disableTTL?: boolean,
  ) => Promise<TFile | Record<string, unknown> | null>;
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
  provisionContext,
  reserveDestination,
  releaseDestination,
  getFileStrategy,
  getStrategyFunctions,
  createFile,
  fileRecordExists,
  getRetentionExpiry,
}: MCPFileTransferStorageDeps): MCPFileTransferSaver {
  const localReservedBytes = new Map<string, number>();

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
      throw new MCPFileTransferPolicyError(
        'file transfer requires an authenticated user',
        'auth_required',
      );
    }

    const appConfig = req.config;
    const mergedFileConfig = mergeFileConfig(appConfig?.fileConfig);
    const endpointFileConfig = getEndpointFileConfig({
      fileConfig: mergedFileConfig,
      endpoint: endpoint ?? EModelEndpoint.agents,
      endpointType,
    });
    if (endpointFileConfig?.disabled === true) {
      throw new MCPFileTransferPolicyError(
        'file handling is disabled for this endpoint',
        'disabled',
      );
    }
    if (
      endpointFileConfig?.fileSizeLimit != null &&
      endpointFileConfig.fileSizeLimit > 0 &&
      buffer.byteLength > endpointFileConfig.fileSizeLimit
    ) {
      throw new MCPFileTransferPolicyError(
        `exceeds endpoint fileSizeLimit of ${endpointFileConfig.fileSizeLimit} bytes`,
        'file_size_limit',
      );
    }
    if (
      endpointFileConfig?.supportedMimeTypes != null &&
      endpointFileConfig.supportedMimeTypes.length > 0 &&
      !fileConfig.checkType(mimeType, endpointFileConfig.supportedMimeTypes)
    ) {
      throw new MCPFileTransferPolicyError(
        `MIME type "${mimeType}" is not supported by endpoint file configuration`,
        'mime_type',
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
        'storage_unsupported',
      );
    }

    const file_id = randomUUID();
    let reservationBucket: Map<string, number> | undefined;
    if (endpointFileConfig?.totalSizeLimit != null && endpointFileConfig.totalSizeLimit > 0) {
      let consumedBytes = 0;
      if (provisionContext) {
        consumedBytes = getExistingProvisionBytes(provisionContext);
        reservationBucket = reservedTransferBytesByContext.get(provisionContext);
        if (!reservationBucket) {
          reservationBucket = new Map<string, number>();
          reservedTransferBytesByContext.set(provisionContext, reservationBucket);
        }
      } else {
        for (const bytes of localReservedBytes.values()) {
          consumedBytes += bytes;
        }
        reservationBucket = localReservedBytes;
      }
      if (consumedBytes + buffer.byteLength > endpointFileConfig.totalSizeLimit) {
        throw new MCPFileTransferPolicyError(
          `exceeds endpoint totalSizeLimit of ${endpointFileConfig.totalSizeLimit} bytes`,
          'total_size_limit',
        );
      }
      reservationBucket.set(file_id, buffer.byteLength);
    }

    let reservedSandboxFilename: string | undefined;
    try {
      signal?.throwIfAborted();
      if (reserveDestination) {
        reservedSandboxFilename = reserveDestination({
          file_id,
          filename,
          type: mimeType,
          context: FileContext.message_attachment,
          bytes: buffer.byteLength,
          metadata: {
            destinationChosen: true,
            codeDestination: true,
          },
        } as TFile);
      }
      const retentionExpiry = await getRetentionExpiry(req);
      signal?.throwIfAborted();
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

      const persisted = await withStoredUploadCleanup(
        { ...storedCleanup, trackWrite: true },
        async (beginWrite) => {
          signal?.throwIfAborted();
          beginWrite();
          const saved = await createFile(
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
                  ...(reservedSandboxFilename ? { sandboxFilename: reservedSandboxFilename } : {}),
                },
              },
            },
            true,
          );
          if (!saved) {
            throw new Error('Failed to create persisted file record');
          }
          return normalizePersistedFile(saved as Record<string, unknown>);
        },
      );
      if (persisted.file_id && persisted.file_id !== file_id) {
        if (reservationBucket) {
          reservationBucket.delete(file_id);
          reservationBucket.set(persisted.file_id, buffer.byteLength);
        }
        const destinations = provisionContext?.provisionState?.codeEnvDestinations;
        if (reservedSandboxFilename && destinations?.has(file_id)) {
          destinations.delete(file_id);
          destinations.set(persisted.file_id, reservedSandboxFilename);
        }
      }
      return persisted;
    } catch (error) {
      reservationBucket?.delete(file_id);
      if (reservedSandboxFilename) {
        releaseDestination?.(file_id);
      }
      throw error;
    }
  };
}

export interface ResolvedMCPFileTransferContext {
  fileTransferPolicy: TMCPFileTransferConfig;
  saveMCPFile: MCPFileTransferSaver;
  detectMCPFileType?: MCPFileTransferMimeDetector;
  reserveMCPFileDestination?: MCPFileDestinationResolver;
  sandboxDirectory: string;
}

export interface MCPFileTransferLoadOptions {
  req?: ServerRequest;
  agentId?: string;
  runFileSharingActive?: boolean;
  codeExecutionContext?: Pick<CodeExecutionContext, 'environmentType' | 'codeWorkspace'> | null;
  provisionContext?: MCPProvisionContext;
  provisionContexts?: Map<string, ProvisionToolContext> | Iterable<ProvisionToolContext>;
  sandboxDirectory?: string;
  endpoint?: string;
  endpointType?: EModelEndpoint;
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
  checkRunCodePermission?: () => Promise<boolean>;
  getRoleByName?: Parameters<typeof checkToolRolePermission>[0]['getRoleByName'];
  permissionContext?: string;
  getFileStrategy: MCPFileTransferStorageDeps['getFileStrategy'];
  getStrategyFunctions: MCPFileTransferStorageDeps['getStrategyFunctions'];
  createFile: MCPFileTransferStorageDeps['createFile'];
  fileRecordExists?: MCPFileTransferStorageDeps['fileRecordExists'];
  findFileById?: Parameters<typeof createRecordExists>[0];
  getRetentionExpiry: MCPFileTransferStorageDeps['getRetentionExpiry'];
  detectFileType?: MCPFileTransferMimeDetector;
}

/**
 * Authorizes and constructs the request-scoped MCP file-transfer context at the tool-loading
 * boundary. Returns undefined when disabled, unauthenticated, or when code execution is not
 * available to the requesting user/agent.
 */
export async function resolveMCPFileTransferContext({
  req,
  agentId,
  agentToolKeys,
  runFileSharingActive = false,
  codeExecutionContext,
  provisionContext,
  provisionContexts,
  sandboxDirectory,
  endpoint,
  endpointType,
  checkCapability,
  checkRunCodePermission,
  getRoleByName,
  permissionContext = 'handleTools',
  getFileStrategy,
  getStrategyFunctions,
  createFile,
  fileRecordExists,
  findFileById,
  getRetentionExpiry,
  detectFileType,
}: MCPFileTransferLoadOptions & {
  agentToolKeys: readonly string[];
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
  let hasPermission = false;
  if (checkRunCodePermission) {
    hasPermission = await checkRunCodePermission();
  } else if (getRoleByName) {
    hasPermission = await checkToolRolePermission({
      req: req as Parameters<typeof checkToolRolePermission>[0]['req'],
      user: req.user,
      permissionType: PermissionTypes.RUN_CODE,
      getRoleByName,
      context: permissionContext,
    });
  }
  if (!hasPermission) {
    return undefined;
  }

  const resolvedRecordExists =
    fileRecordExists ?? (findFileById ? createRecordExists(findFileById) : async () => false);
  const effectiveCodeExecutionContext =
    provisionContext?.codeExecutionContext ?? codeExecutionContext;
  const resolvedSandboxDirectory =
    sandboxDirectory ?? CODE_FILE_CONTEXT_ROOTS[getCodeFileLocation(effectiveCodeExecutionContext)];

  const reserveMCPFileDestination = provisionContext
    ? (file: TFile) =>
        reserveCodeFileDestination({
          file,
          context: provisionContext,
          contexts: provisionContexts,
          agentId,
          userId: req.user?.id,
        })
    : undefined;

  return {
    fileTransferPolicy: fileTransferConfig!,
    saveMCPFile: createMCPFileTransferSaver({
      req,
      endpoint,
      endpointType,
      provisionContext,
      reserveDestination: reserveMCPFileDestination,
      releaseDestination: (id) => releaseCodeFileDestination(provisionContext, id),
      getFileStrategy,
      getStrategyFunctions,
      createFile,
      fileRecordExists: resolvedRecordExists,
      getRetentionExpiry,
    }),
    detectMCPFileType: detectFileType,
    ...(reserveMCPFileDestination ? { reserveMCPFileDestination } : {}),
    sandboxDirectory: resolvedSandboxDirectory,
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

const DROPPED_FILE_REASONS: ReadonlySet<string> = new Set<A2ADroppedFileReason>([
  'too_large',
  'total_limit',
  'type_not_allowed',
  'fetch_failed',
  'store_failed',
]);

/** Extracts validated dropped A2A file entries from a tool artifact. */
export function getA2ADroppedFileArtifacts(artifact: unknown): A2ADroppedFile[] {
  if (artifact == null || typeof artifact !== 'object') {
    return [];
  }
  const entries = (artifact as { a2a_dropped_files?: unknown }).a2a_dropped_files;
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.filter(
    (entry): entry is A2ADroppedFile =>
      entry != null &&
      typeof entry === 'object' &&
      typeof (entry as { filename?: unknown }).filename === 'string' &&
      (entry as { filename: string }).filename.length > 0 &&
      typeof (entry as { reason?: unknown }).reason === 'string' &&
      DROPPED_FILE_REASONS.has((entry as { reason: string }).reason),
  );
}

export type DroppedFileAttachment = {
  type: typeof A2A_DROPPED_FILE_TYPE;
  filename: string;
  droppedReason: A2ADroppedFileReason;
  messageId?: string;
  toolCallId?: string;
  conversationId?: string;
};

export type EmittedMCPAttachment =
  | (TFile & { messageId?: string; toolCallId?: string; conversationId?: string })
  | DroppedFileAttachment;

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
 * Also emits any dropped A2A file entries so the user sees them without expanding tool rows.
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
  emit: MCPAttachmentEmitter;
}): void {
  const mcpFiles = getMCPFileArtifacts(artifact);
  const droppedFiles = getA2ADroppedFileArtifacts(artifact);
  if (mcpFiles.length === 0 && droppedFiles.length === 0) {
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
  for (const dropped of droppedFiles) {
    artifactPromises.push(
      (async () => {
        const attachment: DroppedFileAttachment = {
          type: A2A_DROPPED_FILE_TYPE,
          filename: dropped.filename,
          droppedReason: dropped.reason,
          ...(resolvedOwnership ?? {}),
          ...(metadata.run_id != null ? { messageId: metadata.run_id } : {}),
          ...(toolCallId != null ? { toolCallId } : {}),
          ...(metadata.thread_id != null ? { conversationId: metadata.thread_id } : {}),
        };
        emit(attachment);
        return attachment;
      })().catch((error) => {
        logger.error('Error processing dropped A2A file artifact:', getSafeErrorMetadata(error));
        return null;
      }),
    );
  }
}

export type MCPAttachmentEmitter = (fileMetadata: EmittedMCPAttachment) => void;

export function createMCPStreamAttachmentEmitter({
  res,
  streamId,
  jobCreatedAt,
  isStreamWritable,
  writeAttachment,
}: {
  res: unknown;
  streamId: string | null | undefined;
  jobCreatedAt?: number;
  isStreamWritable: (res: unknown, streamId: string | null | undefined) => boolean;
  writeAttachment: (
    res: unknown,
    streamId: string | null | undefined,
    fileMetadata: EmittedMCPAttachment,
    jobCreatedAt?: number,
  ) => void;
}): MCPAttachmentEmitter {
  return (fileMetadata) => {
    const hasHeadersSent = Boolean((res as { headersSent?: unknown } | undefined)?.headersSent);
    if ((streamId || hasHeadersSent) && isStreamWritable(res, streamId)) {
      writeAttachment(res, streamId, fileMetadata, jobCreatedAt);
    }
  };
}

export function createMCPResponsesAttachmentEmitter({
  res,
  tracker,
  metadata,
  toolCallId,
  isStreamWritable,
  buildResponsesAttachment,
  writeResponsesAttachment,
}: {
  res: unknown;
  tracker: unknown;
  metadata: unknown;
  toolCallId?: string;
  isStreamWritable: (res: unknown, streamId: null) => boolean;
  buildResponsesAttachment: (fileMetadata: EmittedMCPAttachment, toolCallId?: string) => unknown;
  writeResponsesAttachment: (
    res: unknown,
    tracker: unknown,
    attachment: unknown,
    metadata: unknown,
  ) => void;
}): MCPAttachmentEmitter {
  return (fileMetadata) => {
    if (isStreamWritable(res, null)) {
      writeResponsesAttachment(
        res,
        tracker,
        buildResponsesAttachment(fileMetadata, toolCallId),
        metadata,
      );
    }
  };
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
