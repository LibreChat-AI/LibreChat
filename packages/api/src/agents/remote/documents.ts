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
import { assertAgentAttachmentLimits, isAgentAttachmentLimitError } from '../attachments';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { convertInputToMessages } from '../responses/service';
import { configuredRequestBudget } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface FileInputHost {
  req: ServerRequest;
  signal?: AbortSignal;
  getFileCipher?: ResponseFileCipherFactory;
  documentDigests?: Map<object, string>;
  /** Receives the files of function results that this request leaves out. */
  leftOut?: Set<object>;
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
  selectRunFiles?: (ids: string[]) => Promise<void>;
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

type Admitted = {
  block: DocumentBlock;
  file: Pick<DocumentInputFile, 'file_id' | 'filename' | 'bytes' | 'type'>;
  stored: boolean;
  replayed: boolean;
  detail?: 'auto' | 'low' | 'high';
};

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
    if (!file || (file.expiredAt && new Date(file.expiredAt).getTime() <= Date.now()))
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
  for (const [i, part] of [...parts.keys()].entries()) {
    const detail = details.get(part);
    const nativePdf =
      byFile.get(files[i])?.type === 'input_file' && files[i].type === 'application/pdf';
    if (detail != null && detail !== 'auto' && !nativePdf)
      throw new FileInputError('This provider cannot apply the requested PDF detail.');
  }
  return new Map(
    [...parts].map(([part, source], i): [object, Admitted] => [
      part,
      {
        block: byFile.get(files[i])!,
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
  if (error instanceof FileInputError && error.status < 500) return error.message;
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
        const shared = formatToolResultDocument(block, file.filename);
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
  protocol: 'chat' | 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, DocumentBlock> | undefined> {
  if (!Array.isArray(input)) return;
  const messages = await admitFiles(protocol, input, host);
  // A file in a function result stays a filename placeholder unless every agent can read it there.
  const results = protocol === 'responses' ? toolResultFiles(input) : [];
  const { admitted, notes } =
    host && results.length && readsToolResultDocuments(host)
      ? await admitToolResultFiles(results, host, [...messages.values()])
      : { admitted: new Map<object, Admitted>(), notes: new Map<object, DocumentBlock>() };
  const entries = [
    ...messages,
    ...results.flatMap((part): [object, Admitted][] => {
      const entry = admitted.get(part);
      return entry ? [[part, entry]] : [];
    }),
  ];
  if (!host || !(entries.length || notes.size)) return;

  const ordered = { content: entries.map(([, { block }]) => block) };
  dedupeDocumentNames([ordered], activeRecipients(host));
  const resolved = new Map(notes);
  for (const [i, [part, { file, detail }]] of entries.entries()) {
    const block = ordered.content[i];
    const takesDetail = block.type === 'input_file' && file.type === 'application/pdf';
    resolved.set(part, detail && takesDetail ? { ...block, detail } : block);
  }
  const ids = [
    ...new Set(entries.flatMap(([, { file, stored }]) => (stored ? [file.file_id] : []))),
  ];
  if (ids.length) await Promise.all([host.selectSdkFiles?.(ids), host.selectRunFiles?.(ids)]);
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
