import { randomUUID, createHash } from 'node:crypto';
import {
  EModelEndpoint,
  paramEndpoints,
  getEndpointFileConfig,
  mergeFileConfig,
} from 'librechat-data-provider';
import type { FileMethods } from '@librechat/data-schemas';
import type { Providers } from '@librechat/agents';
import type { DocumentInputFile, DocumentRecipient } from '~/files/encode/document';
import type { DocumentBlock, ServerRequest, StrategyFunctions } from '~/types';
import type { InternalMessage } from '../responses/service';
import type { OpenStoredFile } from '~/files/encode/utils';
import type { InputItem } from '../responses/types';
import {
  encodeAndFormatDocuments,
  encodeDocumentsWithStore,
  dedupeDocumentNames,
  DocumentValidationError,
  supportsDocumentInput,
} from '~/files/encode/document';
import {
  FileInputError,
  MAX_REMOTE_DOCUMENT_BYTES,
  parseRemoteDocumentUrl,
  readConfiguredRemoteDocument,
} from './documentUrl';
import {
  readStoredFile,
  AttachmentSizeError,
  isAttachmentObjectNotFoundError,
} from '~/files/encode/utils';
import {
  assertInspectableFileInput,
  assertModelBoundContent,
} from '~/middleware/modelBoundContent';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { convertInputToMessages } from '../responses/service';
import { assertAgentAttachmentLimits } from '../attachments';
import { configuredRequestBudget } from '~/utils/timeouts';
import { collectReachableAgents } from '../traversal';
export type FileInputHost = (
  | {
      req: ServerRequest;
      runtime?: undefined;
      getStrategyFunctions: (source: string) => StrategyFunctions;
    }
  | {
      runtime: { appConfig?: ServerRequest['config'] };
      req?: undefined;
      openFile: OpenStoredFile;
      getStrategyFunctions?: undefined;
    }
) & {
  signal?: AbortSignal;
  documentDigests?: Map<object, string>;
  principal: { userId: string; tenantId?: string | null };
  primaryConfig: DocumentRecipient;
  recipients: DocumentRecipient[];
  selectSdkFiles?: (ownedIds: string[]) => Promise<void>;
  getFiles: FileMethods['getFiles'];
};

export function getFileInputConfig(host?: FileInputHost): ServerRequest['config'] | undefined {
  return host?.runtime ? host.runtime.appConfig : host?.req?.config;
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

/** Resolves only file parts supplied on this request. The original payload remains the input to
 * admission and persistence. A provider block can replace only its exact source part. */
export async function resolveRemoteInputFiles(
  protocol: 'chat' | 'responses',
  input: unknown,
  host?: FileInputHost,
): Promise<ReadonlyMap<object, DocumentBlock> | undefined> {
  if (!Array.isArray(input)) return;
  const appConfig = getFileInputConfig(host);
  const inline = new Map<DocumentInputFile, string>();
  const parts = new Map<object, DocumentInputFile | string>();
  const ids = new Set<string>();
  const urls = new Map<DocumentInputFile, URL>();
  const details = new Map<object, 'auto' | 'low' | 'high'>();
  for (const item of input) {
    const message = record(item);
    if (!message) continue;
    const isOutput = protocol === 'responses' && message.type === 'function_call_output';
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
          appConfig?.fileConfig?.remoteDocumentOrigins,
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
  const { principal, primaryConfig } = host;
  const recipients = collectReachableAgents(host.recipients).filter(
    (agent) => agent === primaryConfig || agent.provider != null,
  );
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
  if (ids.size || urls.size) {
    const knownSizes = submitted.map((value) => ({
      bytes: typeof value === 'string' ? 0 : value.bytes,
    }));
    for (const policy of policies)
      assertAgentAttachmentLimits({
        attachments: knownSizes,
        fileConfig: appConfig?.fileConfig,
        ...policy,
      });
  }
  const stored = ids.size
    ? await host.getFiles({
        file_id: { $in: [...ids] },
        user: principal.userId,
        $and: [{ tenantId: principal.tenantId ?? null }],
      })
    : [];
  const byId = new Map((stored ?? []).map((file) => [file.file_id, file]));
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
    assertInspectableFileInput(appConfig?.filters, input);
    const config = mergeFileConfig(appConfig?.fileConfig);
    let totalLimit = MAX_REMOTE_DOCUMENT_BYTES;
    let fileLimit = Math.min(MAX_REMOTE_DOCUMENT_BYTES, config.serverFileSizeLimit ?? Infinity);
    for (const policy of policies) {
      const limits = getEndpointFileConfig({ fileConfig: config, ...policy });
      fileLimit = Math.min(fileLimit, limits.fileSizeLimit ?? Infinity);
      totalLimit = Math.min(totalLimit, limits.totalSizeLimit ?? Infinity);
    }
    let remaining = totalLimit - admittedBytes;
    const transferSignal = configuredRequestBudget(appConfig, 'fileFetchMs', host.signal).signal;
    const downloads = new Map<string, Awaited<ReturnType<typeof readConfiguredRemoteDocument>>>();
    for (const [file, url] of urls) {
      const received =
        downloads.get(url.href) ??
        (await readConfiguredRemoteDocument(
          url,
          appConfig,
          Math.min(fileLimit, remaining),
          (type) =>
            policies.every(
              (policy) =>
                filterFilesByEndpointRuntimeConfig(appConfig, {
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
  assertModelBoundContent({ filters: appConfig?.filters, files });
  // Count each occurrence in the submitted messages, including the same stored file used twice.
  const occurrences = files.map(({ bytes, type }) => ({ bytes, type }));
  for (const { endpoint, endpointType } of policies) {
    assertAgentAttachmentLimits({
      attachments: occurrences,
      fileConfig: appConfig?.fileConfig,
      endpoint,
      endpointType,
    });
    if (
      filterFilesByEndpointRuntimeConfig(appConfig, { files, endpoint, endpointType }).length !==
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
    const encoding = {
      provider: provider as Providers,
      endpoint: endpoint ?? undefined,
      model: model_parameters?.model ?? primaryConfig.model ?? undefined,
      useResponsesApi: model_parameters?.useResponsesApi === true,
      recipients,
      inlineContent: inline,
      requireAll: true,
    };
    result = host.runtime
      ? await encodeDocumentsWithStore(appConfig, uniqueFiles, encoding, (file, budget, limit) =>
          readStoredFile(file, host.openFile, budget, limit),
        )
      : await encodeAndFormatDocuments(host.req, uniqueFiles, encoding, host.getStrategyFunctions);
  } catch (error) {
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
    throw new FileInputError('Document storage could not be read.', 502);
  }
  if (result.documents.length !== uniqueFiles.length) {
    throw new FileInputError('File input cannot be delivered to the configured provider.');
  }
  const byFile = new Map(uniqueFiles.map((file, i) => [file, result.documents[i]]));
  const ordered = { content: files.map((file) => byFile.get(file)!) };
  dedupeDocumentNames([ordered], recipients);
  const resolved = new Map<object, DocumentBlock>(
    [...parts.keys()].map((part, i) => {
      const block = ordered.content[i];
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
  groupAssistantParts = false,
  failedTools?: ReadonlySet<string>,
): Promise<InternalMessage[]> {
  const files = await resolveRemoteInputFiles('responses', input, host);
  if (!files) return submitted;
  return convertInputToMessages(input, 2, files, groupAssistantParts, failedTools).map(
    (message, index) => ({
      ...submitted[index],
      content: message.content,
    }),
  );
}

type AdmittedFileInput = Pick<
  FileInputHost,
  'principal' | 'getFiles' | 'signal' | 'primaryConfig' | 'recipients' | 'selectSdkFiles'
> & { groupAssistantParts?: boolean; failedTools?: ReadonlySet<string> };

export interface RemoteAgentFileServices {
  fileInputHost: (admitted: AdmittedFileInput) => FileInputHost;
  chatInputFiles: (
    input: unknown,
    admitted: AdmittedFileInput,
  ) => ReturnType<typeof resolveRemoteInputFiles>;
}

/** Bind storage once. Both protocol adapters recheck ownership and recipient policy for every input. */
export function createRemoteAgentFileServices(
  appConfig: ServerRequest['config'],
  openFile: OpenStoredFile,
): RemoteAgentFileServices {
  const host = (input: AdmittedFileInput): FileInputHost => ({
    ...input,
    runtime: { appConfig },
    openFile,
  });
  return {
    fileInputHost: host,
    chatInputFiles: (input: unknown, admitted: AdmittedFileInput) =>
      resolveRemoteInputFiles('chat', input, host(admitted)),
  };
}
