import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { ErrorTypes, FileSources } from 'librechat-data-provider';
import type { A2ARuntimeOptions, TFile } from 'librechat-data-provider';
import type { GenericTool } from '@librechat/agents';
import type { Part } from '@a2a-js/sdk';
import type { MCPFileTransferSaver, MCPFileTransferStorageDeps } from '~/mcp/fileTransfer';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { TFilterFilesByAgentAccess } from '../resources';
import type { A2AReturnedFile } from './artifacts';
import type { A2AAgent } from './card';
import { extractCodeArtifactText, getExtractedTextFormat } from '~/files/code/extract';
import { createMCPFileTransferSaver } from '~/mcp/fileTransfer';
import { classifyCodeArtifact } from '~/files/code/classify';
import { hasActiveFilePolicy } from '~/protection/files';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveDownloadPath } from '~/storage/path';
import { createRecordExists } from '~/files/orphan';
import { A2ARunError } from './errors';

/** Stores what the remote agent returned. Ours, not the agent's: it only shows up in the chat. */
export const A2A_FILES_TOOL = 'a2a_files';

/** The host's side of files: what the user attached, and where a returned one goes. */
export interface A2AFileHost {
  /** The files of the user's message, each checked against their access again. */
  getInputs: () => Promise<TFile[]>;
  read: (file: TFile, signal?: AbortSignal) => Promise<AsyncIterable<Uint8Array>>;
  save: MCPFileTransferSaver;
}

/** Hands what was stored to the host. The graph of a subagent tells it of no tool's end. */
export type A2AFileDelivery = (output: {
  name: string;
  tool_call_id: string;
  content: string;
  artifact: { mcp_files: TFile[] };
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

/** The files of one run, in both directions. */
export class A2AFiles {
  private readonly received: Received[] = [];

  constructor(private readonly host: A2AFileHost) {}

  get pending(): boolean {
    return this.received.length > 0;
  }

  add(file: Received): void {
    this.received.push(file);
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
        const stored = await Promise.all(files.map((file) => this.store(file, signal)));
        const saved = stored.filter((file) => file != null);
        const lost = files.filter((_file, index) => stored[index] == null).map(({ name }) => name);
        const text = [
          ...saved.map(({ filename }) => filename),
          ...lost.map((name) => `${name}: could not be stored`),
        ].join('\n');
        const artifact = { mcp_files: saved };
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
  ): Promise<TFile | undefined> {
    try {
      return await this.host.save({
        signal,
        buffer: data,
        filename: name,
        mimeType: type,
        toolName: 'a2a',
        serverName: host,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn('[a2a] A returned file was not stored', getSafeErrorMetadata(error));
      return undefined;
    }
  }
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
  const timeout = AbortSignal.timeout(options.rpcTimeoutMs);
  try {
    const response = await agent.download(source, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return false;
    const data = Buffer.from(await response.arrayBuffer());
    const path = source.pathname.split('/').pop();
    files.add({ data, type, host, name: name || path || 'file' });
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    logger.debug('[a2a] A returned file was not downloaded', getSafeErrorMetadata(error));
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
  return {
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
