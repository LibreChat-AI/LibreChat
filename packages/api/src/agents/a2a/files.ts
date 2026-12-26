import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import {
  A2A_FILES_TOOL,
  EModelEndpoint,
  ErrorTypes,
  FileSources,
  fileConfig,
  getEndpointFileConfig,
  mergeFileConfig,
} from 'librechat-data-provider';
import type {
  A2ADroppedFile,
  A2ADroppedFileReason,
  A2ARuntimeOptions,
  EndpointFileConfig,
  TFile,
} from 'librechat-data-provider';
import type { GenericTool } from '@librechat/agents';
import type { Part } from '@a2a-js/sdk';
import type { MCPFileTransferSaver, MCPFileTransferStorageDeps } from '~/mcp/fileTransfer';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { TFilterFilesByAgentAccess } from '../resources';
import type { A2AReturnedFile } from './artifacts';
import type { A2AAgent } from './card';
import { createMCPFileTransferSaver, MCPFileTransferPolicyError } from '~/mcp/fileTransfer';
import { extractCodeArtifactText, getExtractedTextFormat } from '~/files/code/extract';
import { classifyCodeArtifact } from '~/files/code/classify';
import { hasActiveFilePolicy } from '~/protection/files';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveDownloadPath } from '~/storage/path';
import { createRecordExists } from '~/files/orphan';
import { A2AFetchError } from './fetch';
import { A2ARunError } from './errors';

export { A2A_FILES_TOOL };

/** The host's side of files: what the user attached, and where a returned one goes. */
export interface A2AFileHost {
  /** The files of the user's message, each checked against their access again. */
  getInputs: () => Promise<TFile[]>;
  read: (file: TFile, signal?: AbortSignal) => Promise<AsyncIterable<Uint8Array>>;
  save: MCPFileTransferSaver;
  /** Endpoint limits for returned files (per-file size, total size, MIME types). */
  limits?: EndpointFileConfig;
}

/** Hands what was stored to the host. The graph of a subagent tells it of no tool's end. */
export type A2AFileDelivery = (output: {
  name: string;
  tool_call_id: string;
  content: string;
  artifact: { mcp_files: TFile[]; a2a_dropped_files?: A2ADroppedFile[] };
}) => Promise<void> | void;

interface Received {
  name: string;
  type: string;
  host: string;
  data: Buffer;
}

interface Exchange {
  agent: A2AAgent;
  options: A2ARuntimeOptions;
  signal?: AbortSignal;
}

const accepts = (modes: readonly string[], type: string): boolean =>
  modes.some(
    (mode) =>
      mode === '*/*' ||
      mode === type ||
      (mode.endsWith('/*') && type.startsWith(mode.slice(0, -1))),
  );

async function collect(chunks: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function classifyStoreError(error: unknown): A2ADroppedFileReason {
  if (error instanceof MCPFileTransferPolicyError) {
    if (error.code === 'file_size_limit') return 'too_large';
    if (error.code === 'total_size_limit') return 'total_limit';
    if (error.code === 'mime_type' || error.code === 'disabled') return 'type_not_allowed';
  }
  return 'store_failed';
}

/** The files of one run, in both directions. */
export class A2AFiles {
  private readonly received: Received[] = [];
  private readonly dropped: A2ADroppedFile[] = [];
  private admittedBytes = 0;

  constructor(private readonly host: A2AFileHost) {}

  get pending(): boolean {
    return this.received.length > 0 || this.dropped.length > 0;
  }

  get limits(): EndpointFileConfig | undefined {
    return this.host.limits;
  }

  get bytes(): number {
    return this.admittedBytes;
  }

  drop(filename: string, reason: A2ADroppedFileReason): void {
    this.dropped.push({ filename, reason });
  }

  /** Checks endpoint file limits before admitting or downloading a returned file. */
  checkPolicy(type: string, byteLength?: number): A2ADroppedFileReason | undefined {
    const { limits } = this.host;
    if (!limits) return undefined;
    if (limits.disabled === true) return 'type_not_allowed';
    if (
      byteLength != null &&
      limits.fileSizeLimit != null &&
      limits.fileSizeLimit > 0 &&
      byteLength > limits.fileSizeLimit
    ) {
      return 'too_large';
    }
    if (
      limits.supportedMimeTypes != null &&
      limits.supportedMimeTypes.length > 0 &&
      !fileConfig.checkType(type, limits.supportedMimeTypes)
    ) {
      return 'type_not_allowed';
    }
    if (
      byteLength != null &&
      limits.totalSizeLimit != null &&
      limits.totalSizeLimit > 0 &&
      this.admittedBytes + byteLength > limits.totalSizeLimit
    ) {
      return 'total_limit';
    }
    return undefined;
  }

  add(file: Received): boolean {
    const refusal = this.checkPolicy(file.type, file.data.byteLength);
    if (refusal != null) {
      this.drop(file.name, refusal);
      return false;
    }
    this.admittedBytes += file.data.byteLength;
    this.received.push(file);
    return true;
  }

  /**
   * The user's files as parts of the message, by content and never by address. One that cannot go
   * along ends the run, since an answer that ignored it would look like one that read it.
   */
  async load({ agent, options, signal }: Exchange): Promise<Part[]> {
    const inputs = await this.host.getInputs();
    if (inputs.length === 0) return [];
    if (!options.sendFiles || inputs.some(({ type }) => !accepts(agent.inputModes, type))) {
      throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
    }
    let left = options.maxFileBytes;
    const parts: Part[] = [];
    for (const file of inputs) {
      if (file.bytes > left) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
      const value = await collect(await this.host.read(file, signal), left);
      left -= value.byteLength;
      const content = { $case: 'raw' as const, value };
      parts.push({ content, mediaType: file.type, filename: file.filename, metadata: undefined });
    }
    return parts;
  }

  /** The graph tool that stores the received files, so that they appear as attachments. */
  createTool(signal?: AbortSignal, deliver?: A2AFileDelivery): GenericTool {
    return tool(
      async (_input, config?: { toolCall?: { id?: string } }) => {
        const files = this.received.splice(0);
        const preDropped = this.dropped.splice(0);
        const results = await Promise.all(files.map((file) => this.store(file, signal)));
        const saved: TFile[] = [];
        const storeDropped: A2ADroppedFile[] = [];
        results.forEach((result, index) => {
          if (result.file != null) {
            saved.push(result.file);
            return;
          }
          const rejected = files[index];
          this.admittedBytes = Math.max(0, this.admittedBytes - rejected.data.byteLength);
          storeDropped.push({ filename: rejected.name, reason: result.reason });
        });
        const dropped = [...preDropped, ...storeDropped];
        const text = [
          ...saved.map(({ filename }) => filename),
          ...dropped.map(({ filename }) => `${filename}: could not be stored`),
        ].join('\n');
        const artifact = {
          mcp_files: saved,
          ...(dropped.length > 0 ? { a2a_dropped_files: dropped } : {}),
        };
        const id = config?.toolCall?.id;
        if (id) {
          await deliver?.({ name: A2A_FILES_TOOL, tool_call_id: id, content: text, artifact });
        }
        return [text, artifact];
      },
      {
        name: A2A_FILES_TOOL,
        description: 'Stores the files that the remote agent returned.',
        schema: { type: 'object', properties: {} },
        responseFormat: 'content_and_artifact',
      },
    );
  }

  private async store(
    { data, name, type, host }: Received,
    signal?: AbortSignal,
  ): Promise<{ file: TFile; reason?: never } | { file?: never; reason: A2ADroppedFileReason }> {
    try {
      const file = await this.host.save({
        signal,
        buffer: data,
        filename: name,
        mimeType: type,
        toolName: 'a2a',
        serverName: host,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
      return { file };
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn('[a2a] A returned file was not stored', getSafeErrorMetadata(error));
      return { reason: classifyStoreError(error) };
    }
  }
}

async function readBoundedResponse(
  response: Response,
  byteLimit: number,
  perFileCap: number,
  controller: AbortController,
): Promise<
  { data: Buffer; exceeded?: never } | { data?: never; exceeded: 'too_large' | 'total_limit' }
> {
  if (!response.body) {
    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength > byteLimit) {
      return { exceeded: data.byteLength > perFileCap ? 'too_large' : 'total_limit' };
    }
    return { data };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        controller.abort();
        await reader.cancel().catch(() => undefined);
        return { exceeded: bytes > perFileCap ? 'too_large' : 'total_limit' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { data: Buffer.concat(chunks) };
}

/** Takes in a returned file, downloading one that came as an address. False when it cannot. */
export async function receiveA2AFile(
  files: A2AFiles,
  { source, name, type }: A2AReturnedFile,
  { agent, options, signal }: Exchange,
): Promise<boolean> {
  const { host } = agent;
  if (!(source instanceof URL)) {
    files.add({ name: name || 'file', type, host, data: source });
    return true;
  }
  const path = source.pathname.split('/').pop();
  const filename = name || path || 'file';
  const preRefusal = files.checkPolicy(type);
  if (preRefusal != null) {
    files.drop(filename, preRefusal);
    return false;
  }
  const { limits } = files;
  const perFileCap = Math.min(
    options.maxFileBytes,
    limits?.fileSizeLimit != null && limits.fileSizeLimit > 0 ? limits.fileSizeLimit : Infinity,
  );
  let totalCap = options.maxFileBytes;
  if (limits?.totalSizeLimit != null) {
    totalCap = limits.totalSizeLimit > 0 ? limits.totalSizeLimit : Infinity;
  }
  const remaining = totalCap - files.bytes;
  if (remaining <= 0) {
    files.drop(filename, 'total_limit');
    return false;
  }
  const byteLimit = Math.min(perFileCap, remaining);

  const controller = new AbortController();
  const timeout = AbortSignal.timeout(options.rpcTimeoutMs);
  const downloadSignal = signal
    ? AbortSignal.any([signal, timeout, controller.signal])
    : AbortSignal.any([timeout, controller.signal]);
  try {
    const response = await agent.download(source, { signal: downloadSignal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      files.drop(filename, 'fetch_failed');
      return false;
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > byteLimit) {
      controller.abort();
      await response.body?.cancel().catch(() => undefined);
      files.drop(filename, declaredLength > perFileCap ? 'too_large' : 'total_limit');
      return false;
    }
    const result = await readBoundedResponse(response, byteLimit, perFileCap, controller);
    if (result.exceeded != null) {
      files.drop(filename, result.exceeded);
      return false;
    }
    return files.add({ data: result.data, type, host, name: filename });
  } catch (error) {
    signal?.throwIfAborted();
    logger.debug('[a2a] A returned file was not downloaded', getSafeErrorMetadata(error));
    const reason: A2ADroppedFileReason =
      error instanceof A2AFetchError && error.reason === 'size' ? 'too_large' : 'fetch_failed';
    files.drop(filename, reason);
    return false;
  }
}

export interface A2AFileHostDeps
  extends Pick<
    MCPFileTransferStorageDeps,
    'getFileStrategy' | 'createFile' | 'getRetentionExpiry'
  > {
  findFileById: Parameters<typeof createRecordExists>[0];
  req: ServerRequest;
  agentId: string;
  getInputs: () => readonly TFile[];
  loadFiles: (ids: string[]) => Promise<TFile[]>;
  filterFiles: TFilterFilesByAgentAccess;
  getStrategyFunctions: (source: string) => StrategyFunctions;
}

/** The same preview that a file from a code run gets. A file policy has not seen this text. */
async function readPreview(
  { buffer, filename: name, mimeType: type }: Parameters<MCPFileTransferSaver>[0],
  req: ServerRequest,
): Promise<Pick<TFile, 'text' | 'textFormat'>> {
  if (hasActiveFilePolicy(req.config?.filters)) return {};
  const text = await extractCodeArtifactText(buffer, name, type, classifyCodeArtifact(name, type));
  return text == null ? {} : { text, textFormat: getExtractedTextFormat(name, type, text) };
}

export function createA2AFileHost({
  req,
  agentId,
  getInputs,
  loadFiles,
  filterFiles,
  findFileById,
  getStrategyFunctions,
  ...storage
}: A2AFileHostDeps): A2AFileHost {
  type SaveInput = Parameters<MCPFileTransferSaver>[0];
  const previews = new Map<string, { input: SaveInput; count: number }>();
  const previewKey = (sha256: unknown, filename: unknown, mimeType: unknown) =>
    `${String(sha256 ?? '')}\0${String(filename ?? '')}\0${String(mimeType ?? '')}`;
  /** The text that the side panel opens a page, a component or a document with. */
  const createFile: typeof storage.createFile = async (file, ...rest) => {
    const metadata = file.metadata as { mcpFileTransfer?: { sha256?: unknown } } | undefined;
    const entry = previews.get(
      previewKey(metadata?.mcpFileTransfer?.sha256, file.filename, file.type),
    );
    const preview = entry ? await readPreview(entry.input, req) : {};
    return storage.createFile({ ...file, ...preview }, ...rest);
  };
  /** One saver per host so returned files count together against `totalSizeLimit`. */
  const saveFile = createMCPFileTransferSaver({
    ...storage,
    req,
    createFile,
    getStrategyFunctions,
    fileRecordExists: createRecordExists(findFileById),
  });
  const limits = getEndpointFileConfig({
    fileConfig: mergeFileConfig(req?.config?.fileConfig),
    endpoint: EModelEndpoint.agents,
  });
  return {
    limits,
    async getInputs() {
      const ids = [...new Set(getInputs().map(({ file_id }) => file_id))];
      if (ids.length === 0) return [];
      const userId = req.user?.id;
      /** File contents cannot be inspected on their way out, so an active policy keeps them. */
      if (!userId || hasActiveFilePolicy(req.config?.filters)) {
        throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
      }
      const files = await filterFiles({
        userId,
        agentId,
        role: req.user?.role,
        files: await loadFiles(ids),
      });
      if (files.length !== ids.length) throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
      return files;
    },
    async read(file, signal) {
      const { getDownloadStream } = getStrategyFunctions(file.source ?? FileSources.local);
      /** Such as one that was only indexed for File Search. */
      if (!getDownloadStream) throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
      return getDownloadStream(req, resolveDownloadPath(file), { signal });
    },
    async save(input) {
      const key = previewKey(input.sha256, input.filename, input.mimeType);
      previews.set(key, { input, count: (previews.get(key)?.count ?? 0) + 1 });
      try {
        return await saveFile(input);
      } finally {
        const left = (previews.get(key)?.count ?? 1) - 1;
        if (left > 0) previews.set(key, { input, count: left });
        else previews.delete(key);
      }
    },
  };
}
