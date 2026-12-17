import { logger } from '@librechat/data-schemas';
import { randomUUID, createHash } from 'node:crypto';
import {
  EModelEndpoint,
  paramEndpoints,
  getEndpointFileConfig,
  mergeFileConfig,
} from 'librechat-data-provider';
import type { FileOwnerScope, OwnedFileRecord } from '@librechat/data-schemas';
import type { Providers } from '@librechat/agents';
import type { DocumentInputFile, DocumentRecipient } from '~/files/encode/document';
import type { DocumentBlock, ServerRequest, StrategyFunctions } from '~/types';
import type { ResponseFileCipherFactory } from './fileCipher';
import type { InternalMessage } from '../responses/service';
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
  FileInputError,
  MAX_REMOTE_DOCUMENT_BYTES,
  parseRemoteDocumentUrl,
  readRemoteDocument,
} from './documentUrl';
import {
  assertInspectableFileInput,
  assertModelBoundContent,
} from '~/middleware/modelBoundContent';
import { AttachmentSizeError, isAttachmentObjectNotFoundError } from '~/files/encode/utils';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { convertInputToMessages } from '../responses/service';
import { assertAgentAttachmentLimits } from '../attachments';
import { configuredRequestBudget } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface FileInputHost {
  req: ServerRequest;
  signal?: AbortSignal;
  getFileCipher?: ResponseFileCipherFactory;
  documentDigests?: Map<object, string>;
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

/** Resolves only file parts supplied on this request. The original payload remains the input to
 * admission and persistence. A provider block can replace only its exact source part. */
export async function resolveRemoteInputFiles(
  protocol: 'chat' | 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, DocumentBlock> | undefined> {
  if (!Array.isArray(input)) return;
  const inline = new Map<DocumentInputFile, string>();
  const parts = new Map<object, DocumentInputFile | string>();
  const ids = new Set<string>();
  const urls = new Map<DocumentInputFile, URL>();
  const details = new Map<object, 'auto' | 'low' | 'high'>();
  const toolResults = new Set<object>();
  // A file in a function result stays a filename placeholder unless every agent can read it there.
  const readsToolResults = host != null && readsToolResultDocuments(host);
  for (const item of input) {
    const message = record(item);
    if (!message) continue;
    const isOutput = protocol === 'responses' && message.type === 'function_call_output';
    if (isOutput && !readsToolResults) continue;
    const content = isOutput ? message.output : message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const block = record(part);
      if (block?.type === (protocol === 'chat' ? 'input_file' : 'file')) {
        throw new FileInputError('Unsupported file content part for this API.');
      }
      if (block?.type !== (protocol === 'chat' ? 'file' : 'input_file')) continue;
      if (!isOutput && message.role !== 'user') {
        throw new FileInputError('File inputs require a user message.');
      }
      if (isOutput) toolResults.add(block);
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
  if (!parts.size) return;

  if (!host) throw new FileInputError('This execution host does not support file inputs.');
  const { req, principal, primaryConfig } = host;
  const recipients = activeRecipients(host);
  const policies = recipients.map((agent) => {
    if (!supportsDocumentInput(agent.provider, agent.model_parameters?.useResponsesApi)) {
      throw new FileInputError('The configured provider does not support document input.');
    }
    const endpoint = agent.endpoint ?? agent.provider;
    return {
      endpoint,
      endpointType: paramEndpoints.has(endpoint ?? '') ? undefined : EModelEndpoint.custom,
    };
  });
  // Reject a long list of references before it can turn into a database query.
  // Repeated references occupy separate positions in the request.
  const submitted = [...parts.values()];
  const replayedParts = host.replayedParts;
  const currentPositions = replayedParts?.size
    ? [...parts.keys()].flatMap((part, index) => (replayedParts.has(part) ? [] : [index]))
    : undefined;
  function checkAttachmentLimits(sizes: Array<{ bytes: number; type?: string }>) {
    const current = currentPositions?.map((index) => sizes[index]);
    for (const policy of policies) {
      if (current?.length) {
        assertAgentAttachmentLimits({ attachments: current, req, ...policy });
      }
      // All replayed bytes consume context, but only the current turn consumes its count allowance.
      assertAgentAttachmentLimits({
        attachments: sizes,
        req,
        ...policy,
        enforceAttachmentCount: current == null,
      });
    }
  }
  if (ids.size || urls.size) {
    const knownSizes = submitted.map((value) => ({
      bytes: typeof value === 'string' ? 0 : value.bytes,
    }));
    checkAttachmentLimits(knownSizes);
  }
  let stored: OwnedFileRecord[] = [];
  if (ids.size) {
    try {
      stored = await host.getOwnedFiles([...ids], principal);
    } catch (error) {
      logger.error('[Remote file input] Metadata lookup failed', getSafeErrorMetadata(error));
      throw new FileInputError(
        'Document storage could not be read.',
        502,
        'file_storage_unavailable',
      );
    }
  }
  const byId = new Map(stored.map((file) => [file.file_id, file]));
  const files = submitted.map((value) => {
    if (typeof value !== 'string') return value;
    const file = byId.get(value);
    if (!file || (file.expiredAt && new Date(file.expiredAt).getTime() <= Date.now()))
      throw new FileInputError('File not found.', 404);
    if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0) {
      throw new FileInputError('Stored file has no valid size.');
    }
    return file;
  });
  // Count submitted occurrences before storage reads. A repeated ID still occupies two positions.
  const admittedBytes =
    protocol === 'responses' ? files.reduce((sum, file) => sum + file.bytes, 0) : 0;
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
    const transferSignal = configuredRequestBudget(req.config, 'fileFetchMs', host.signal).signal;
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
  const uniqueFiles = [...new Set(files)];
  let result;
  try {
    result = await encodeAndFormatDocuments(
      req,
      uniqueFiles,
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
  if (result.documents.length !== uniqueFiles.length) {
    throw new FileInputError('File input cannot be delivered to the configured provider.');
  }
  const byFile = new Map(uniqueFiles.map((file, i) => [file, result.documents[i]]));
  const ordered = { content: files.map((file) => byFile.get(file)!) };
  dedupeDocumentNames([ordered], recipients);
  const resolved = new Map<object, DocumentBlock>(
    [...parts.keys()].map((part, i) => {
      const block = toolResults.has(part)
        ? formatToolResultDocument(ordered.content[i], files[i].filename)
        : ordered.content[i];
      const detail = details.get(part);
      if (detail === undefined) return [part, block];
      if (block.type === 'input_file' && files[i].type === 'application/pdf') {
        return [part, { ...block, detail }];
      }
      if (detail !== 'auto')
        throw new FileInputError('This provider cannot apply the requested PDF detail.');
      return [part, block];
    }),
  );
  if (ids.size) await host.selectSdkFiles?.([...ids]);
  return resolved;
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
