import { randomUUID, createHash } from 'node:crypto';
import { isFileDeleting, logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  paramEndpoints,
  getEndpointFileConfig,
  mergeFileConfig,
  normalizeEndpointName,
} from 'librechat-data-provider';
import type { FileOwnerScope, OwnedFileRecord } from '@librechat/data-schemas';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { Providers } from '@librechat/agents';
import type { DocumentInputFile, DocumentRecipient } from '~/files/encode/document';
import type { InternalContentPart, InternalMessage } from '../responses/service';
import type { DocumentBlock, ServerRequest, StrategyFunctions } from '~/types';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { InputItem } from '../responses/types';
import {
  encodeAndFormatDocuments,
  dedupeDocumentNames,
  DocumentValidationError,
  formatToolResultDocument,
  supportsDocumentInput,
  supportsToolResultDocument,
} from '~/files/encode/document';
import {
  AttachmentSizeError,
  getConfiguredFileSizeLimit,
  getFileStream,
  isAttachmentObjectNotFoundError,
} from '~/files/encode/utils';
import {
  uncheckedPdf,
  FileInputError,
  MAX_REMOTE_DOCUMENT_BYTES,
  parseRemoteDocumentUrl,
  readRemoteDocument,
} from './documentUrl';
import {
  assertInspectableFileInput,
  assertModelBoundContent,
} from '~/middleware/modelBoundContent';
import { assertAgentAttachmentLimits, isAgentAttachmentLimitError } from '../attachments';
import { DocumentPageLimitError, limitRequestPages } from '~/files/encode/pages';
import { getImageSizeLimit, validateImage } from '~/files/validation';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { runGuardedEncode } from '~/files/encode/memoryGuard';
import { convertInputToMessages } from '../responses/service';
import { DocumentServiceError } from '~/files/upload/errors';
import { usesVertexAI } from '~/endpoints/anthropic/vertex';
import { configuredRequestBudget } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveVision } from '~/endpoints/vision';
import { sniffImageMimeType } from '~/files/mime';

/** What a file adds to the size limit of a turn. One sent several times counts each time. */
/** `file_id` only for a stored file. */
export type AdmittedFileSize = { bytes: number; type?: string; file_id?: string };

export interface FileInputHost {
  req: ServerRequest;
  signal?: AbortSignal;
  getOwnerText?: OwnerTextFactory;
  documentDigests?: Map<object, string>;
  /** Receives the files of function results that this request leaves out. */
  leftOut?: Set<object>;
  /** Receives the sizes of the files that the request sends, once all of them are admitted. */
  admittedFiles?: AdmittedFileSize[];
  /** File parts decoded from authenticated response history for this execution. */
  replayedParts?: ReadonlySet<object>;
  principal: FileOwnerScope;
  primaryConfig: DocumentRecipient;
  /** The agents that read the history: the primary one and its handoffs. A subagent gets only its task. */
  recipients: DocumentRecipient[];
  getOwnedFiles: (fileIds: string[], owner: FileOwnerScope) => Promise<OwnedFileRecord[]>;
  getStrategyFunctions: (source: string) => StrategyFunctions;
  /** Lends the stored files of the turn to the agent's SDK worker, once all of them are admitted. */
  selectSdkFiles?: (ids: string[]) => Promise<void>;
  /** Offers the same files to the agent's subagents, if it shares files with them. */
  selectRunFiles?: (ids: string[]) => void;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function inlineFile(input: Record<string, unknown>, inline: Map<DocumentInputFile, string>) {
  const { filename, file_data } = input;
  if (typeof filename !== 'string' || !filename.trim() || typeof file_data !== 'string') {
    throw new FileInputError('Inline file input requires filename and file_data.');
  }
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+)(={0,2})$/i.exec(file_data);
  if (
    !match ||
    match[2].length % 4 === 1 ||
    (match[3].length && (match[2].length + match[3].length) % 4 !== 0)
  ) {
    throw new FileInputError('file_data must be a nonempty base64 data URL with a MIME type.');
  }
  const file = {
    file_id: randomUUID(),
    filename,
    source: 'remote_inline',
    filepath: '',
    type: match[1].toLowerCase(),
    bytes: Math.floor((match[2].length * 3) / 4),
  };
  inline.set(file, match[2] + match[3]);
  return file;
}

function activeRecipients({ recipients, primaryConfig }: FileInputHost): DocumentRecipient[] {
  return recipients.filter((agent) => agent === primaryConfig || agent.provider != null);
}

function readsToolResultDocuments(host: FileInputHost): boolean {
  return activeRecipients(host).every((agent) =>
    supportsToolResultDocument(agent.provider, agent.model_parameters?.useResponsesApi),
  );
}

async function readOwnedFiles(host: FileInputHost, ids: string[]): Promise<OwnedFileRecord[]> {
  try {
    return await host.getOwnedFiles(ids, host.principal);
  } catch (error) {
    logger.error('[Remote file input] Metadata lookup failed', getSafeErrorMetadata(error));
    throw new FileInputError(
      'Document storage could not be read.',
      502,
      'file_storage_unavailable',
    );
  }
}

export type ResolvedInputMediaBlock = DocumentBlock | InternalContentPart;

const SUPPORTED_STORED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

type Admitted = {
  block: ResolvedInputMediaBlock;
  file: Pick<DocumentInputFile, 'file_id' | 'filename' | 'bytes' | 'type'>;
  stored: boolean;
  replayed: boolean;
  detail?: 'auto' | 'low' | 'high';
};

function imageLimitError(limit: number): FileInputError {
  const megabytes = Number((limit / (1024 * 1024)).toFixed(1));
  return new FileInputError(
    `Image input exceeds the ${megabytes} MB limit for the configured provider.`,
    413,
  );
}

async function encodeStoredInputImage(
  file: OwnedFileRecord,
  detail: 'auto' | 'low' | 'high',
  host: FileInputHost,
  recipients: DocumentRecipient[],
  policies: Array<{ endpoint?: string | null; endpointType?: EModelEndpoint }>,
  encodingMethods: Record<string, StrategyFunctions>,
): Promise<InternalContentPart> {
  const { req, primaryConfig } = host;
  const effectiveEndpoint = primaryConfig.endpoint ?? primaryConfig.provider ?? '';
  const mergedConfig = mergeFileConfig(req.config?.fileConfig);
  const endpointConfig = getEndpointFileConfig({
    fileConfig: mergedConfig,
    endpoint: effectiveEndpoint,
    endpointType: paramEndpoints.has(effectiveEndpoint) ? undefined : EModelEndpoint.custom,
  });
  const anthropicOnVertex = usesVertexAI(
    req.config?.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig,
  );
  let lowestLimit: number | undefined;
  for (const recipient of recipients) {
    const rawEndpoint = recipient.endpoint ?? recipient.provider ?? effectiveEndpoint;
    const recipientEndpoint =
      rawEndpoint === EModelEndpoint.agents
        ? (recipient.provider ?? effectiveEndpoint)
        : rawEndpoint;
    const recipientProvider = recipient.provider ?? recipientEndpoint;
    const explicitLimit = getConfiguredFileSizeLimit(req, {
      provider: recipientProvider as Providers,
      endpoint: recipientEndpoint,
      explicit: true,
    });
    const limit = getImageSizeLimit(recipientProvider, explicitLimit, {
      endpoint: recipientEndpoint,
      vertex: recipientEndpoint === EModelEndpoint.anthropic && anthropicOnVertex,
    });
    if (limit != null && (lowestLimit == null || limit < lowestLimit)) {
      lowestLimit = limit;
    }
  }
  if (lowestLimit != null && file.bytes > lowestLimit) {
    throw imageLimitError(lowestLimit);
  }
  const maxBytes = Math.min(
    file.bytes,
    MAX_REMOTE_DOCUMENT_BYTES,
    mergedConfig.serverFileSizeLimit || Infinity,
    endpointConfig.fileSizeLimit || Infinity,
    lowestLimit ?? Infinity,
  );
  let processed;
  try {
    processed = await runGuardedEncode(file.bytes, () =>
      getFileStream(
        req,
        file,
        encodingMethods,
        host.getStrategyFunctions,
        configuredRequestBudget(req.config, 'imageFetchMs', host.signal),
        Number.isFinite(maxBytes) ? maxBytes : undefined,
      ),
    );
  } catch (error) {
    if (host.signal?.aborted) throw new FileInputError('Document request cancelled.');
    if (isAttachmentObjectNotFoundError(error)) throw new FileInputError('File not found.', 404);
    if (error instanceof AttachmentSizeError) {
      throw lowestLimit != null && maxBytes === lowestLimit
        ? imageLimitError(lowestLimit)
        : new FileInputError('Image input exceeds the configured size limit.', 413);
    }
    throw new FileInputError(
      'Document storage could not be read.',
      502,
      'file_storage_unavailable',
    );
  }
  if (!processed?.content) {
    throw new FileInputError('File not found.', 404);
  }
  const buffer = Buffer.from(processed.content, 'base64');
  const sniffed = sniffImageMimeType(buffer);
  if (!sniffed || !SUPPORTED_STORED_IMAGE_MIMES.has(sniffed)) {
    throw new FileInputError('Stored image has an unsupported or invalid image format.');
  }
  for (const { endpoint, endpointType } of policies) {
    if (
      filterFilesByEndpointRuntimeConfig(req.config, {
        files: [{ bytes: buffer.length, type: sniffed, metadata: file.metadata }],
        endpoint,
        endpointType,
        skipTotalSizeLimit: true,
      }).length !== 1
    ) {
      throw new FileInputError(
        'File input exceeds the size limit or its type is disallowed for the configured endpoint.',
      );
    }
  }
  const primaryEndpoint =
    effectiveEndpoint === EModelEndpoint.agents
      ? (primaryConfig.provider ?? '')
      : effectiveEndpoint;
  const validation = await validateImage(
    buffer,
    buffer.length,
    primaryConfig.provider ?? primaryEndpoint,
    lowestLimit,
    {
      endpoint: primaryEndpoint,
      vertex: primaryEndpoint === EModelEndpoint.anthropic && anthropicOnVertex,
    },
  );
  if (!validation.isValid) {
    if (validation.limit != null) {
      throw imageLimitError(validation.limit);
    }
    throw new FileInputError('The image content or size is invalid for the configured provider.');
  }
  return {
    type: 'image_url',
    image_url: {
      url: `data:${sniffed};base64,${processed.content}`,
      detail,
    },
  };
}

/** Admits the files of these messages together, or none of them. `earlier` holds the files already
 * admitted for this request, which share its limits, and `transfer` ends its downloads. */
async function admitFiles(
  protocol: 'chat' | 'responses',
  input: unknown[],
  host: FileInputHost | undefined,
  earlier: Admitted[] = [],
  transfer?: AbortSignal,
): Promise<Map<object, Admitted>> {
  const inline = new Map<DocumentInputFile, string>();
  const parts = new Map<object, DocumentInputFile | string>();
  const imageParts = new Set<object>();
  const ids = new Set<string>();
  const urls = new Map<DocumentInputFile, URL>();
  const details = new Map<object, 'auto' | 'low' | 'high'>();
  for (const item of input) {
    const message = record(item);
    if (!message) continue;
    const { content } = message;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const block = record(part);
      if (block?.type === (protocol === 'chat' ? 'input_file' : 'file')) {
        throw new FileInputError('Unsupported file content part for this API.');
      }
      if (
        protocol === 'responses' &&
        block?.type === 'input_image' &&
        block.file_id !== undefined
      ) {
        if (message.role !== 'user') {
          throw new FileInputError('Image file inputs require a user message.');
        }
        if (
          typeof block.file_id !== 'string' ||
          !block.file_id.trim() ||
          block.image_url !== undefined
        ) {
          throw new FileInputError('Provide exactly one of file_id or image_url.');
        }
        if (block.detail !== undefined) {
          if (block.detail !== 'auto' && block.detail !== 'low' && block.detail !== 'high') {
            throw new FileInputError('Invalid image detail.');
          }
          details.set(block, block.detail);
        }
        ids.add(block.file_id);
        parts.set(block, block.file_id);
        imageParts.add(block);
        continue;
      }
      if (block?.type !== (protocol === 'chat' ? 'file' : 'input_file')) continue;
      if (message.role !== 'user') {
        throw new FileInputError('File inputs require a user message.');
      }
      const fields = protocol === 'chat' ? record(block.file) : block;
      if (!fields) throw new FileInputError('File input requires a file object.');
      if (protocol === 'responses' && fields.detail !== undefined) {
        if (fields.detail !== 'auto' && fields.detail !== 'low' && fields.detail !== 'high') {
          throw new FileInputError('Invalid document detail.');
        }
        details.set(block, fields.detail);
      }
      if (fields.file_url !== undefined) {
        if (
          protocol !== 'responses' ||
          fields.file_id !== undefined ||
          fields.file_data !== undefined
        ) {
          throw new FileInputError('Provide exactly one supported file input.');
        }
        const url = parseRemoteDocumentUrl(
          fields.file_url,
          host?.req.config?.fileConfig?.remoteDocumentOrigins,
        );
        if (
          fields.filename !== undefined &&
          (typeof fields.filename !== 'string' || !fields.filename.trim())
        ) {
          throw new FileInputError('Invalid filename.');
        }
        const file = {
          file_id: randomUUID(),
          source: 'remote_url',
          filepath: '',
          filename: typeof fields.filename === 'string' ? fields.filename : 'document',
          type: '',
          bytes: 0,
        };
        urls.set(file, url);
        parts.set(block, file);
        continue;
      }
      if (fields.file_id === undefined) {
        parts.set(block, inlineFile(fields, inline));
        continue;
      }
      if (
        typeof fields.file_id !== 'string' ||
        !fields.file_id.trim() ||
        fields.file_data !== undefined
      ) {
        throw new FileInputError('Provide exactly one of file_id or file_data.');
      }
      ids.add(fields.file_id);
      parts.set(block, fields.file_id);
    }
  }
  if (!parts.size) return new Map();

  if (!host) throw new FileInputError('This execution host does not support file inputs.');
  const { req, primaryConfig } = host;
  const recipients = activeRecipients(host);
  const hasDocumentParts = parts.size > imageParts.size;
  const hasImageParts = imageParts.size > 0;
  const policies = recipients.map((agent) => {
    if (
      hasDocumentParts &&
      !supportsDocumentInput(agent.provider, agent.model_parameters?.useResponsesApi)
    ) {
      throw new FileInputError('The configured provider does not support document input.');
    }
    const endpoint = agent.endpoint ?? agent.provider;
    const isCustom = !paramEndpoints.has(endpoint ?? '');
    if (hasImageParts) {
      if (agent.vision === false || agent.text_only === true) {
        throw new FileInputError('The configured provider does not support image input.');
      }
      if (agent.vision !== true) {
        const customEndpointConfig = isCustom
          ? req.config?.endpoints?.custom?.find(
              (item) =>
                normalizeEndpointName(item.name ?? '') === normalizeEndpointName(endpoint ?? ''),
            )
          : undefined;
        const vision = resolveVision({
          appConfig: req.config,
          endpoint: endpoint ?? '',
          model: agent.model_parameters?.model ?? agent.model,
          customEndpointConfig,
          textOnly: agent.text_only ?? undefined,
        });
        if (vision === false) {
          throw new FileInputError('The configured provider does not support image input.');
        }
      }
    }
    return {
      endpoint,
      endpointType: isCustom ? EModelEndpoint.custom : undefined,
    };
  });
  // Reject a long list of references before it can turn into a database query.
  // Repeated references occupy separate positions in the request.
  const submitted = [...parts.values()];
  const replayed = [...parts.keys()].map((part) => host.replayedParts?.has(part) === true);
  const hasReplay = replayed.includes(true) || earlier.some((entry) => entry.replayed);
  // Without its ID, a file that is sent several times counts each time.
  const admitted = earlier.map(({ file: { bytes, type }, replayed }) => ({
    size: { bytes, type },
    replayed,
  }));
  function checkAttachmentLimits(sizes: Array<{ bytes: number; type?: string }>) {
    const attachments = [...admitted.map(({ size }) => size), ...sizes];
    const current = [
      ...admitted.flatMap((entry) => (entry.replayed ? [] : [entry.size])),
      ...sizes.filter((_, index) => !replayed[index]),
    ];
    for (const policy of policies) {
      if (hasReplay && current.length) {
        assertAgentAttachmentLimits({ attachments: current, req, ...policy });
      }
      // All replayed bytes consume context, but only the current turn consumes its count allowance.
      assertAgentAttachmentLimits({
        attachments,
        req,
        ...policy,
        enforceAttachmentCount: !hasReplay,
      });
    }
  }
  if (ids.size || urls.size) {
    const knownSizes = submitted.map((value) => ({
      bytes: typeof value === 'string' ? 0 : value.bytes,
    }));
    checkAttachmentLimits(knownSizes);
  }
  const stored = ids.size ? await readOwnedFiles(host, [...ids]) : [];
  const byId = new Map(stored.map((file) => [file.file_id, file]));
  const files = submitted.map((value) => {
    if (typeof value !== 'string') return value;
    const file = byId.get(value);
    if (
      !file ||
      isFileDeleting(file) ||
      (file.expiredAt && new Date(file.expiredAt).getTime() <= Date.now())
    )
      throw new FileInputError('File not found.', 404);
    if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0) {
      throw new FileInputError('Stored file has no valid size.');
    }
    return file;
  });
  // Count submitted occurrences before storage reads. A repeated ID still occupies two positions.
  const admittedBytes =
    protocol === 'responses'
      ? [...earlier.map(({ file }) => file), ...files].reduce((sum, file) => sum + file.bytes, 0)
      : 0;
  if (admittedBytes > MAX_REMOTE_DOCUMENT_BYTES) {
    throw new FileInputError('Document inputs exceed the configured size limit.', 413);
  }
  if (urls.size) {
    assertInspectableFileInput(req.config?.filters, input);
    const config = mergeFileConfig(req.config?.fileConfig);
    let totalLimit = MAX_REMOTE_DOCUMENT_BYTES;
    let fileLimit = Math.min(MAX_REMOTE_DOCUMENT_BYTES, config.serverFileSizeLimit || Infinity);
    for (const policy of policies) {
      const limits = getEndpointFileConfig({ fileConfig: config, ...policy });
      fileLimit = Math.min(fileLimit, limits.fileSizeLimit || Infinity);
      totalLimit = Math.min(totalLimit, limits.totalSizeLimit || Infinity);
    }
    let remaining = totalLimit - admittedBytes;
    const transferSignal =
      transfer ?? configuredRequestBudget(req.config, 'fileFetchMs', host.signal).signal;
    const downloads = new Map<string, Awaited<ReturnType<typeof readRemoteDocument>>>();
    for (const [file, url] of urls) {
      const received =
        downloads.get(url.href) ??
        (await readRemoteDocument(
          url,
          req,
          Math.min(fileLimit, remaining),
          (type) =>
            policies.every(
              (policy) =>
                filterFilesByEndpointRuntimeConfig(req.config, {
                  files: [{ ...file, type }],
                  ...policy,
                }).length === 1,
            ),
          transferSignal,
        ));
      if (received.bytes > remaining)
        throw new FileInputError('Document inputs exceed the configured size limit.', 413);
      downloads.set(url.href, received);
      file.type = received.type;
      file.bytes = received.bytes;
      if (file.filename === 'document')
        file.filename = received.type === 'application/pdf' ? 'document.pdf' : 'document.txt';
      inline.set(file, received.content);
      remaining -= received.bytes;
    }
  }
  if (host.documentDigests && urls.size) {
    for (const [part, file] of parts) {
      if (typeof file !== 'string' && urls.has(file)) {
        host.documentDigests.set(
          part,
          createHash('sha256').update(inline.get(file)!).digest('hex'),
        );
      }
    }
  }
  assertModelBoundContent({ filters: req.config?.filters, files });
  // Count each occurrence in the submitted messages, including the same stored file used twice.
  const occurrences = files.map(({ bytes, type }) => ({ bytes, type }));
  checkAttachmentLimits(occurrences);
  for (const { endpoint, endpointType } of policies) {
    if (
      filterFilesByEndpointRuntimeConfig(req.config, { files, endpoint, endpointType }).length !==
      files.length
    ) {
      throw new FileInputError(
        'File input exceeds the size limit or its type is disallowed for the configured endpoint.',
      );
    }
  }

  const { provider, endpoint, model_parameters } = primaryConfig;
  const partEntries = [...parts.entries()];
  const uniqueDocFiles = [
    ...new Set(partEntries.flatMap(([part], i) => (imageParts.has(part) ? [] : [files[i]]))),
  ];
  const byFile = new Map<DocumentInputFile, ResolvedInputMediaBlock>();
  if (uniqueDocFiles.length) {
    let result;
    try {
      result = await encodeAndFormatDocuments(
        req,
        uniqueDocFiles,
        {
          provider: provider as Providers,
          endpoint: endpoint ?? undefined,
          model: model_parameters?.model ?? primaryConfig.model ?? undefined,
          useResponsesApi: model_parameters?.useResponsesApi === true,
          recipients,
          inlineContent: inline,
          signal: host.signal,
          requireAll: true,
        },
        host.getStrategyFunctions,
      );
    } catch (error) {
      if (host.signal?.aborted) throw new FileInputError('Document request cancelled.');
      if (isAttachmentObjectNotFoundError(error)) throw new FileInputError('File not found.', 404);
      if (error instanceof DocumentServiceError) throw uncheckedPdf();
      if (error instanceof DocumentValidationError) {
        throw new FileInputError(
          'The document content or size is invalid for the configured provider.',
        );
      }
      if (error instanceof AttachmentSizeError) {
        throw new FileInputError('Document input exceeds the configured size limit.', 413);
      }
      // Storage SDK errors can contain signed URLs or credentials.
      throw new FileInputError(
        'Document storage could not be read.',
        502,
        'file_storage_unavailable',
      );
    }
    if (result.documents.length !== uniqueDocFiles.length) {
      throw new FileInputError('File input cannot be delivered to the configured provider.');
    }
    uniqueDocFiles.forEach((file, i) => byFile.set(file, result.documents[i]));
  }
  const encodedImages = new Map<object, InternalContentPart>();
  if (imageParts.size) {
    const encodingMethods: Record<string, StrategyFunctions> = {};
    const imageCache = new Map<string, InternalContentPart>();
    for (const [i, [part]] of partEntries.entries()) {
      if (!imageParts.has(part)) continue;
      const ownedFile = files[i] as OwnedFileRecord;
      const detail = details.get(part) ?? 'auto';
      const cacheKey = `${ownedFile.file_id}:${detail}`;
      const existing = imageCache.get(cacheKey);
      if (existing) {
        encodedImages.set(part, existing);
        continue;
      }
      const block = await encodeStoredInputImage(
        ownedFile,
        detail,
        host,
        recipients,
        policies,
        encodingMethods,
      );
      imageCache.set(cacheKey, block);
      encodedImages.set(part, block);
    }
  }
  for (const [i, [part]] of partEntries.entries()) {
    if (imageParts.has(part)) continue;
    const detail = details.get(part);
    const nativePdf =
      byFile.get(files[i])?.type === 'input_file' && files[i].type === 'application/pdf';
    if (detail != null && detail !== 'auto' && !nativePdf)
      throw new FileInputError('This provider cannot apply the requested PDF detail.');
  }
  return new Map(
    partEntries.map(([part, source], i): [object, Admitted] => [
      part,
      {
        block: imageParts.has(part) ? encodedImages.get(part)! : byFile.get(files[i])!,
        file: files[i],
        stored: typeof source === 'string',
        replayed: replayed[i],
        detail: details.get(part),
      },
    ]),
  );
}

/** The files of the function results, in the order of the input. */
function toolResultFiles(input: unknown[]): Record<string, unknown>[] {
  return input.flatMap((item) => {
    const result = record(item);
    if (result?.type !== 'function_call_output' || !Array.isArray(result.output)) return [];
    return result.output.flatMap((part) => {
      const block = record(part);
      return block?.type === 'input_file' ? [block] : [];
    });
  });
}

/** Why a function result's file is left out, for the model. A failure that is not about this file,
 * such as a cancelled request, unreadable storage or a content policy, ends the run as elsewhere. */
function leftOutReason(error: unknown, signal?: AbortSignal): string | undefined {
  if (signal?.aborted) return;
  if (isAgentAttachmentLimitError(error))
    return 'The files exceed the configured attachment limit.';
  if (!(error instanceof FileInputError)) return;
  if (error.status < 500 || error.code === 'file_check_unavailable') return error.message;
}

/**
 * Admits each file of a function result by itself, newest first, after the files of the messages
 * and within the same limits. The function has already run, so a file that cannot be delivered
 * becomes its name and the reason instead of failing the request.
 */
async function admitToolResultFiles(
  parts: Record<string, unknown>[],
  host: FileInputHost,
  earlier: Admitted[],
): Promise<{ admitted: Map<object, Admitted>; notes: Map<object, DocumentBlock> }> {
  const admitted = new Map<object, Admitted>();
  const notes = new Map<object, DocumentBlock>();
  const ids = parts.flatMap(({ file_id }) =>
    typeof file_id === 'string' && file_id.trim() ? [file_id] : [],
  );
  const owned = ids.length ? await readOwnedFiles(host, [...new Set(ids)]) : [];
  const reader: FileInputHost = {
    ...host,
    getOwnedFiles: async (wanted) => owned.filter(({ file_id }) => wanted.includes(file_id)),
  };
  // One slow address must not give each of the others a full wait.
  const transfer = parts.some(({ file_url }) => file_url !== undefined)
    ? configuredRequestBudget(host.req.config, 'fileFetchMs', host.signal).signal
    : undefined;
  for (const part of [...parts].reverse()) {
    try {
      const input = [{ role: 'user', content: [part] }];
      const before = [...earlier, ...admitted.values()];
      const entries = await admitFiles('responses', input, reader, before, transfer);
      for (const [source, { block, file, ...entry }] of entries) {
        const shared = formatToolResultDocument(block as DocumentBlock, file.filename);
        admitted.set(source, { ...entry, file, block: shared });
      }
    } catch (error) {
      const reason = leftOutReason(error, host.signal);
      if (reason == null) throw error;
      const file = owned.find(({ file_id }) => file_id === part.file_id);
      if (file) assertModelBoundContent({ filters: host.req.config?.filters, files: [file] });
      const name = typeof part.filename === 'string' ? part.filename : file?.filename;
      host.leftOut?.add(part);
      notes.set(part, { type: 'text', text: `[File: ${name ?? 'unknown'}] Left out: ${reason}` });
    }
  }
  return { admitted, notes };
}

/** Resolves only file parts supplied on this request. The original payload remains the input to
 * admission and persistence. A provider block can replace only its exact source part. */
export async function resolveRemoteInputFiles(
  protocol: 'chat',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, DocumentBlock> | undefined>;
export async function resolveRemoteInputFiles(
  protocol: 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, ResolvedInputMediaBlock> | undefined>;
export async function resolveRemoteInputFiles(
  protocol: 'chat' | 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, ResolvedInputMediaBlock> | undefined>;
export async function resolveRemoteInputFiles(
  protocol: 'chat' | 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, ResolvedInputMediaBlock> | undefined> {
  if (!Array.isArray(input)) return;
  const messages = await admitFiles(protocol, input, host);
  // A file in a function result stays a filename placeholder unless every agent can read it there.
  const results = protocol === 'responses' ? toolResultFiles(input) : [];
  const { admitted, notes } =
    host && results.length && readsToolResultDocuments(host)
      ? await admitToolResultFiles(results, host, [...messages.values()])
      : {
          admitted: new Map<object, Admitted>(),
          notes: new Map<object, ResolvedInputMediaBlock>(),
        };
  const entries = [
    ...messages,
    ...results.flatMap((part): [object, Admitted][] => {
      const entry = admitted.get(part);
      return entry ? [[part, entry]] : [];
    }),
  ];
  if (!host || !(entries.length || notes.size)) return;
  host.admittedFiles?.push(
    ...entries.map(
      ([
        ,
        {
          stored,
          file: { bytes, type, file_id },
        },
      ]) => ({ bytes, type, ...(stored && { file_id }) }),
    ),
  );

  const ordered = { content: entries.map(([, { block }]) => block) };
  dedupeDocumentNames([ordered], activeRecipients(host));
  const resolved = new Map<object, ResolvedInputMediaBlock>(notes);
  for (const [i, [part, { file, detail }]] of entries.entries()) {
    const block = ordered.content[i];
    const takesDetail = block.type === 'input_file' && file.type === 'application/pdf';
    resolved.set(part, detail && takesDetail ? { ...block, detail } : block);
  }
  const ids = [
    ...new Set(entries.flatMap(([, { file, stored }]) => (stored ? [file.file_id] : []))),
  ];
  if (ids.length) {
    host.selectRunFiles?.(ids);
    await host.selectSdkFiles?.(ids);
  }
  return resolved;
}

/** Fits the formatted messages of a run to the PDF pages that its agents' providers accept, as web
 * chat does. The caller is told when the newest message alone holds too many, unless a function
 * returned them: it has already run, so its files make room as those of earlier messages do.
 * Subagents set no limit here: they get only their task, not these messages. */
export function fitRemotePages(messages: BaseMessage[], host: FileInputHost): void {
  const answered = messages[messages.length - 1]?.getType() === 'tool';
  const readers = activeRecipients(host).map(({ provider, model, model_parameters }) => ({
    provider,
    model,
    model_parameters,
  }));
  try {
    limitRequestPages(answered ? [...messages, { content: null }] : messages, readers);
  } catch (error) {
    if (!(error instanceof DocumentPageLimitError)) throw error;
    throw new FileInputError(
      `The PDF files in this request have ${error.pages} pages together, and the configured model accepts ${error.limit}.`,
    );
  }
}

/** Replace only model-bound content. Submitted messages retain their continuation metadata and
 * the separately constructed persistence chain retains its filename placeholders. */
export async function prepareRemoteResponseFileMessages(
  input: string | InputItem[],
  submitted: InternalMessage[],
  host: FileInputHost,
): Promise<InternalMessage[]> {
  const files = await resolveRemoteInputFiles('responses', input, host);
  if (!files) return submitted;
  return convertInputToMessages(input, 2, files).map((message, index) => ({
    ...submitted[index],
    content: message.content,
  }));
}
