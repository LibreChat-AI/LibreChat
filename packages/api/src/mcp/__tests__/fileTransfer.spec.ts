import { createHash } from 'node:crypto';
import {
  A2A_DROPPED_FILE_TYPE,
  EToolResources,
  FileContext,
  FileSources,
  Tools,
  resolveMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type { FileProvisionCommit } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { ProvisionToolContext } from '~/files/provision/callback';
import type { ServerRequest } from '~/types';
import type * as t from '../types';
import {
  createMCPFileTransferSaver,
  createMCPResponsesAttachmentEmitter,
  deriveMCPResourceFilename,
  enqueueMCPFileArtifacts,
  resolveMCPFileTransferContext,
  transferMCPToolResources,
} from '../fileTransfer';
import { createGeneratedFileQueue, createProvisionFilesCallback } from '~/files/provision/callback';
import { planCodeFileUploads, prepareQueuedCodeFileContext } from '~/files/code/queued';
import { createFileProvisionRecovery } from '~/files/operations';
import { toAttachmentData } from '~/agents/responses/handlers';
import { primeResources } from '~/agents/resources';
import { formatToolContent } from '../parsers';
import { loadMCPTools } from '../loading';

const SYNTHETIC_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n%%EOF\n',
  'utf8',
);
const BINARY_PDF = Buffer.concat([SYNTHETIC_PDF, Buffer.from([0x00, 0xfe, 0xff])]);

function makeReq(overrides: Partial<ServerRequest> = {}): ServerRequest {
  return {
    user: { id: 'user-1', role: 'USER', tenantId: 'tenant-1' },
    config: {
      fileStrategy: FileSources.local,
      mcpSettings: {
        fileTransfer: {
          enabled: true,
          maxFiles: 10,
          maxFileBytes: 20 * 1024 * 1024,
          maxTotalBytes: 50 * 1024 * 1024,
        },
      },
    },
    ...overrides,
  } as unknown as ServerRequest;
}

function createFakeFileStorage() {
  return {
    recovery: createFileProvisionRecovery(),
    acquireFileProvision: jest.fn(async () => true),
    releaseFileProvision: jest.fn(async () => true),
    commitFileProvision: jest.fn(async (_commit: FileProvisionCommit) => true),
  };
}

describe('MCP binary file transfer to code interpreter', () => {
  it('transfers binary and uncompressed PDF blobs through storage, queues them for execute_code, and survives reload priming', async () => {
    const storedBuffers = new Map<string, Buffer>();
    const storedRecords = new Map<string, TFile>();
    const req = makeReq();

    const saveMCPFile = createMCPFileTransferSaver({
      req,
      endpoint: 'agents',
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: async ({ fileName, buffer }) => {
          const filepath = `/uploads/user-1/${fileName}`;
          storedBuffers.set(filepath, buffer);
          return filepath;
        },
        deleteFile: jest.fn(async () => undefined),
      }),
      createFile: async (data) => {
        const record = {
          object: 'file',
          embedded: false,
          usage: 0,
          ...data,
        } as unknown as TFile;
        storedRecords.set(record.file_id, record);
        return record;
      },
      fileRecordExists: async ({ file_id }) => storedRecords.has(file_id),
      getRetentionExpiry: async () => ({}),
    });

    const toolResult: t.MCPToolCallResponse = {
      content: [
        { type: 'text', text: '{"name":"invoice.pdf"}' },
        {
          type: 'resource',
          resource: {
            uri: 'file:///mail/attachments/invoice.pdf',
            mimeType: 'application/pdf',
            blob: BINARY_PDF.toString('base64'),
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///mail/attachments/ascii.pdf',
            mimeType: 'application/pdf',
            blob: SYNTHETIC_PDF.toString('base64'),
          },
        },
      ],
    };

    const policy = resolveMCPFileTransferPolicy({ enabled: true });
    const fileTransfers = await transferMCPToolResources({
      result: toolResult,
      policy,
      serverName: 'ms365',
      toolName: 'download-bytes',
      saveFile: saveMCPFile,
      conversationId: 'conv-1',
    });

    expect(fileTransfers.size).toBe(2);
    const [text, artifacts] = formatToolContent(toolResult, 'openai', { fileTransfers });

    const binarySha = createHash('sha256').update(BINARY_PDF).digest('hex');
    const asciiSha = createHash('sha256').update(SYNTHETIC_PDF).digest('hex');
    expect(text).toContain('Sandbox Path: /mnt/data/invoice.pdf');
    expect(text).toContain(`SHA-256: ${binarySha}`);
    expect(text).toContain('Sandbox Path: /mnt/data/ascii.pdf');
    expect(text).toContain(`SHA-256: ${asciiSha}`);
    expect(text).not.toContain('%PDF-1.4');
    expect(artifacts?.mcp_files).toHaveLength(2);

    // Unrecognized providers also receive the sandbox path and file artifact without base64.
    const [unrecognizedText, unrecognizedArtifacts] = formatToolContent(
      toolResult,
      'unknown' as t.Provider,
      { fileTransfers },
    );
    expect(unrecognizedText).toContain('Sandbox Path: /mnt/data/invoice.pdf');
    expect(unrecognizedArtifacts?.mcp_files).toHaveLength(2);

    // Tool-end callback queues the saved files onto the agent's code provisioning queue.
    const ctx: ProvisionToolContext = {};
    const agentToolContexts = new Map<string, ProvisionToolContext>([['agent-1', ctx]]);
    const queueGeneratedFile = createGeneratedFileQueue({ agentToolContexts });
    const artifactPromises: Promise<unknown>[] = [];
    const emitted: unknown[] = [];

    enqueueMCPFileArtifacts({
      artifact: artifacts,
      metadata: { run_id: 'msg-1', thread_id: 'conv-1', agentId: 'agent-1' },
      toolCallId: 'call-1',
      artifactPromises,
      queueGeneratedFile,
      emit: (fileMeta) => emitted.push(fileMeta),
    });

    const persistedAttachments = (await Promise.all(artifactPromises)) as TFile[];
    expect(persistedAttachments).toHaveLength(2);
    expect(emitted).toHaveLength(2);

    // Next execute_code call uploads the exact original bytes to the code environment.
    const uploadedBytes = new Map<string, Buffer>();
    const provisionToCodeEnv = jest.fn(
      async ({ file, sandboxFilename }: { file: TFile; sandboxFilename?: string }) => {
        const name = sandboxFilename ?? file.filename;
        uploadedBytes.set(name, storedBuffers.get(file.filepath)!);
        const ref = {
          kind: 'user' as const,
          id: 'user-1',
          storage_session_id: 'sess-1',
          file_id: `code-${file.file_id}`,
          sandboxFilename: name,
          executionProfile: 'default' as const,
        };
        return {
          referenceSet: { codeEnvRef: ref },
          refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
          sandboxFilename: name,
        };
      },
    );

    const fileStorage = createFakeFileStorage();
    fileStorage.commitFileProvision.mockImplementation(async (commit) => {
      const record = storedRecords.get(commit.claim.file_id);
      if (record && commit.code) {
        record.metadata = {
          ...(record.metadata ?? {}),
          codeEnvRef: commit.code.ref,
        };
      }
      return true;
    });

    const provisionFiles = createProvisionFilesCallback({
      req,
      fileStorage,
      agentToolContexts,
      provisionToCodeEnv,
      provisionToVectorDB: jest.fn(),
      updateFile: jest.fn(async () => undefined),
      updateCodeEnvRef: jest.fn(async () => undefined),
      addEmbeddedEntity: jest.fn(async () => undefined),
    });

    const codeFiles = await provisionFiles([Tools.execute_code], 'agent-1');
    expect(codeFiles.map((entry) => entry.name).sort()).toEqual(['ascii.pdf', 'invoice.pdf']);
    expect(uploadedBytes.get('invoice.pdf')).toEqual(BINARY_PDF);
    expect(uploadedBytes.get('ascii.pdf')).toEqual(SYNTHETIC_PDF);

    // After reload on a subsequent turn:
    // 1) When the Code API session is still live, primeResources mounts the persisted attachment directly.
    const liveRecord = structuredClone(storedRecords.get(persistedAttachments[0].file_id)!);
    const primedLive = await primeResources({
      req,
      appConfig: req.config,
      agentId: 'agent-1',
      attachments: Promise.resolve([liveRecord]),
      requestFileSet: new Set(),
      tool_resources: undefined,
      getFiles: async () => [],
      enabledToolResources: new Set([EToolResources.execute_code]),
      codeRouteKey: 'default',
    });
    expect(primedLive.tool_resources?.execute_code?.files?.map((file) => file.file_id)).toEqual([
      liveRecord.file_id,
    ]);

    // 2) When the Code API session expired (or was never provisioned on turn 1), primeResources queues
    //    it for lazy re-provisioning from LibreChat storage on the next code execution call.
    const unprovisionedRecord = structuredClone(liveRecord);
    if (unprovisionedRecord.metadata) {
      delete unprovisionedRecord.metadata.codeEnvRef;
      delete unprovisionedRecord.metadata.codeEnvRefs;
    }
    const primedDeferred = await primeResources({
      req,
      appConfig: req.config,
      agentId: 'agent-1',
      attachments: Promise.resolve([unprovisionedRecord]),
      requestFileSet: new Set(),
      tool_resources: undefined,
      getFiles: async () => [],
      enabledToolResources: new Set([EToolResources.execute_code]),
      codeRouteKey: 'default',
    });
    expect(primedDeferred.provisionState?.codeEnvFiles.map((file) => file.file_id)).toEqual([
      unprovisionedRecord.file_id,
    ]);
  });

  it('keeps default behavior when disabled or on tool errors, and preserves plain UTF-8 text blobs', async () => {
    const saveFile = jest.fn();
    const binaryResult: t.MCPToolCallResponse = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///report.pdf',
            mimeType: 'application/pdf',
            blob: BINARY_PDF.toString('base64'),
          },
        },
      ],
    };

    const disabled = await transferMCPToolResources({
      result: binaryResult,
      policy: resolveMCPFileTransferPolicy(undefined),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile,
    });
    expect(disabled.size).toBe(0);
    expect(saveFile).not.toHaveBeenCalled();

    const errored = await transferMCPToolResources({
      result: { ...binaryResult, isError: true },
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile,
    });
    expect(errored.size).toBe(0);
    expect(saveFile).not.toHaveBeenCalled();

    const textResult: t.MCPToolCallResponse = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///notes.cs',
            mimeType: 'text/plain',
            blob: Buffer.from('class Service {}', 'utf8').toString('base64'),
          },
        },
      ],
    };
    const textTransfers = await transferMCPToolResources({
      result: textResult,
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile,
    });
    expect(textTransfers.size).toBe(0);
    const [formatted, artifacts] = formatToolContent(textResult, 'openai', {
      fileTransfers: textTransfers,
    });
    expect(formatted).toContain('Resource Text: class Service {}');
    expect(artifacts).toBeUndefined();
  });

  it('enforces maxFiles, maxFileBytes, maxTotalBytes, invalid base64, and MIME allowlist with spoofing protection', async () => {
    const saveFile = jest.fn(async ({ filename, mimeType, buffer }) => ({
      file_id: `id-${filename}`,
      filename,
      type: mimeType,
      bytes: buffer.byteLength,
      filepath: `/uploads/${filename}`,
      user: 'user-1',
      object: 'file' as const,
      embedded: false,
      usage: 0,
      context: FileContext.message_attachment,
    }));

    const elfBinary = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]);
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]);
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

    const result: t.MCPToolCallResponse = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///bad.pdf',
            mimeType: 'application/pdf',
            blob: '%%%not-base64%%%',
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///spoofed.pdf',
            mimeType: 'application/pdf',
            blob: elfBinary.toString('base64'),
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///contract.docx',
            mimeType: docxMime,
            blob: zipBytes.toString('base64'),
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///too-big.pdf',
            mimeType: 'application/pdf',
            blob: Buffer.concat([SYNTHETIC_PDF, Buffer.alloc(128, 0)]).toString('base64'),
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///second.pdf',
            mimeType: 'application/pdf',
            blob: BINARY_PDF.toString('base64'),
          },
        },
      ],
    };

    const policy = resolveMCPFileTransferPolicy({
      enabled: true,
      maxFiles: 1,
      maxFileBytes: 100,
      maxTotalBytes: 200,
      allowedMimeTypes: ['application/pdf', docxMime],
    });

    const outcomes = await transferMCPToolResources({
      result,
      policy,
      serverName: 'ms365',
      toolName: 'download',
      saveFile,
      detectFileType: async (buf) => {
        if (buf[0] === 0x7f) return { mime: 'application/x-elf' };
        if (buf[0] === 0x50 && buf[1] === 0x4b) return { mime: 'application/zip' };
        return undefined;
      },
    });

    expect(outcomes.get(0)).toMatchObject({
      status: 'rejected',
      reason: 'invalid base64 encoding',
    });
    expect(outcomes.get(1)).toMatchObject({
      status: 'rejected',
      reason: 'MIME type "application/x-elf" is not allowed by fileTransfer policy',
    });
    expect(outcomes.get(2)).toMatchObject({
      status: 'transferred',
      mimeType: docxMime,
      sandboxFilename: 'contract.docx',
    });
    expect(outcomes.get(3)).toMatchObject({
      status: 'rejected',
      reason: 'exceeds maxFileBytes limit of 100 bytes',
    });
    expect(outcomes.get(4)).toMatchObject({
      status: 'rejected',
      reason: 'exceeds maxFiles limit of 1',
    });
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('sanitizes traversal URIs and deduplicates repeated filenames within one response', () => {
    const used = new Set<string>();
    expect(
      deriveMCPResourceFilename('file:///../../etc/report.pdf', 'application/pdf', 0, used),
    ).toBe('report.pdf');
    expect(deriveMCPResourceFilename('ms365://items/report.pdf', 'application/pdf', 1, used)).toBe(
      'report-2.pdf',
    );
    expect(deriveMCPResourceFilename('ms365://items/att-9', 'application/pdf', 2, used)).toBe(
      'att-9.pdf',
    );
    expect(deriveMCPResourceFilename('file:///..', 'message/rfc822', 3, used)).toBe(
      'mcp_attachment_4.eml',
    );

    const longStem = 'a'.repeat(120);
    const firstLong = deriveMCPResourceFilename(
      `file:///${longStem}.pdf`,
      'application/pdf',
      4,
      used,
    );
    const secondLong = deriveMCPResourceFilename(
      `file:///${longStem}.pdf`,
      'application/pdf',
      5,
      used,
    );
    const thirdLong = deriveMCPResourceFilename(
      `file:///${longStem}.pdf`,
      'application/pdf',
      6,
      used,
    );
    expect(firstLong.length).toBeLessThanOrEqual(120);
    expect(secondLong.length).toBeLessThanOrEqual(120);
    expect(thirdLong.length).toBeLessThanOrEqual(120);
    expect(secondLong).toMatch(/-2\.pdf$/);
    expect(thirdLong).toMatch(/-3\.pdf$/);
    expect(new Set([firstLong, secondLong, thirdLong]).size).toBe(3);
  });

  it('validates and transfers multi-megabyte base64 blobs without RegExp stack overflow', async () => {
    const largePdf = Buffer.concat([BINARY_PDF, Buffer.alloc(5 * 1024 * 1024, 0x42)]);
    const saveFile = jest.fn(async ({ filename, mimeType, buffer }) => ({
      file_id: 'large-pdf-1',
      filename,
      type: mimeType,
      bytes: buffer.byteLength,
      filepath: `/uploads/user-1/${filename}`,
      user: 'user-1',
      source: FileSources.local,
      context: FileContext.message_attachment,
      embedded: false,
      usage: 0,
      object: 'file' as const,
      llmDeliveryPath: 'none' as const,
    }));

    const outcomes = await transferMCPToolResources({
      result: {
        content: [
          {
            type: 'resource',
            resource: {
              uri: 'file:///large-report.pdf',
              mimeType: 'application/pdf',
              blob: largePdf.toString('base64'),
            },
          },
        ],
      },
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'download',
      saveFile,
    });

    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(outcomes.get(0)).toMatchObject({
      status: 'transferred',
      sandboxFilename: 'large-report.pdf',
      bytes: largePdf.byteLength,
    });
  });

  it('preserves UTF-8 application/json blobs above maxFileBytes as inline text', async () => {
    const jsonPayload = JSON.stringify({ data: 'x'.repeat(2048) });
    const saveFile = jest.fn();
    const result: t.MCPToolCallResponse = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///payload.json',
            mimeType: 'application/json',
            blob: Buffer.from(jsonPayload, 'utf8').toString('base64'),
          },
        },
      ],
    };

    const outcomes = await transferMCPToolResources({
      result,
      policy: resolveMCPFileTransferPolicy({ enabled: true, maxFileBytes: 1024 }),
      serverName: 'api',
      toolName: 'fetch-json',
      saveFile,
    });

    expect(saveFile).not.toHaveBeenCalled();
    expect(outcomes.size).toBe(0);
    const [formatted] = formatToolContent(result, 'openai', { fileTransfers: outcomes });
    expect(formatted).toContain(jsonPayload);
  });

  it('normalizes ObjectId-like user and _id returned by createFile into wire strings', async () => {
    const objectIdLike = (value: string) => ({ toString: () => value });
    const saveFile = createMCPFileTransferSaver({
      req: makeReq(),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: async ({ fileName }) => `/uploads/user-1/${fileName}`,
        deleteFile: jest.fn(async () => undefined),
      }),
      createFile: async (data) => ({
        ...data,
        _id: objectIdLike('65f000000000000000000001'),
        user: objectIdLike('user-1'),
      }),
      fileRecordExists: async () => true,
      getRetentionExpiry: async () => ({}),
    });

    const saved = await saveFile({
      buffer: BINARY_PDF,
      filename: 'invoice.pdf',
      mimeType: 'application/pdf',
      sha256: createHash('sha256').update(BINARY_PDF).digest('hex'),
      serverName: 'mail',
      toolName: 'fetch',
    });

    expect(saved.user).toBe('user-1');
    expect(saved._id).toBe('65f000000000000000000001');
  });

  it('cleans up stored bytes when database persistence fails', async () => {
    const deleteFile = jest.fn(async () => undefined);
    const saveFile = createMCPFileTransferSaver({
      req: makeReq(),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: async ({ fileName }) => `/uploads/user-1/${fileName}`,
        deleteFile,
      }),
      createFile: async () => {
        throw new Error('mongo write failed');
      },
      fileRecordExists: async () => false,
      getRetentionExpiry: async () => ({}),
    });

    const outcomes = await transferMCPToolResources({
      result: {
        content: [
          {
            type: 'resource',
            resource: {
              uri: 'file:///report.pdf',
              mimeType: 'application/pdf',
              blob: BINARY_PDF.toString('base64'),
            },
          },
        ],
      },
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile,
    });

    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(outcomes.get(0)).toEqual({
      status: 'rejected',
      reason: 'failed to persist attachment',
      bytes: BINARY_PDF.byteLength,
    });
  });

  it('gates transfer authorization on global opt-in, execute_code capability, role permission, and code tool or shared-file run', async () => {
    const baseDeps = {
      req: makeReq(),
      agentToolKeys: [Tools.execute_code],
      checkCapability: jest.fn(async () => true),
      checkRunCodePermission: jest.fn(async () => true),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({ saveBuffer: jest.fn() }),
      createFile: jest.fn(),
      fileRecordExists: jest.fn(async () => false),
      getRetentionExpiry: jest.fn(async () => ({})),
    };

    expect(
      await resolveMCPFileTransferContext({
        ...baseDeps,
        req: makeReq({
          config: { fileStrategy: FileSources.local, mcpSettings: {} } as ServerRequest['config'],
        }),
      }),
    ).toBeUndefined();

    expect(
      await resolveMCPFileTransferContext({
        ...baseDeps,
        agentToolKeys: ['download_mcp_ms365'],
        runFileSharingActive: false,
      }),
    ).toBeUndefined();

    expect(
      await resolveMCPFileTransferContext({
        ...baseDeps,
        agentToolKeys: ['download_mcp_ms365'],
        runFileSharingActive: true,
      }),
    ).toBeDefined();

    expect(
      await resolveMCPFileTransferContext({
        ...baseDeps,
        checkCapability: jest.fn(async () => false),
      }),
    ).toBeUndefined();

    expect(
      await resolveMCPFileTransferContext({
        ...baseDeps,
        checkRunCodePermission: jest.fn(async () => false),
      }),
    ).toBeUndefined();

    const managed = await resolveMCPFileTransferContext({
      ...baseDeps,
      codeExecutionContext: { environmentType: 'managed' },
    });
    expect(managed?.sandboxDirectory).toBe('/mnt/data');

    const attachedWorkspace = await resolveMCPFileTransferContext({
      ...baseDeps,
      codeExecutionContext: {
        environmentType: 'attached',
        codeWorkspace: { id: 'ws-1', name: 'project' } as never,
      },
    });
    expect(attachedWorkspace?.sandboxDirectory).toBe('$LIBRECHAT_CODE_DATA_DIR');

    const createTools = jest.fn(async () => [{ name: 'loaded' }]);
    await loadMCPTools({
      userId: 'user-1',
      requestedTools: {
        ms365: [{ type: 'all', toolKey: 'sys_mcp_ms365', serverName: 'ms365', config: {} }],
      },
      context: { agentTools: { keys: [Tools.execute_code] } },
      fileTransfer: {
        ...baseDeps,
        codeExecutionContext: {
          environmentType: 'attached',
          codeWorkspace: { id: 'ws-1', name: 'project' } as never,
        },
      },
      getAvailableTools: jest.fn(async () => undefined),
      createTools,
      createTool: jest.fn(async () => null),
    });
    expect(createTools).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxDirectory: '$LIBRECHAT_CODE_DATA_DIR',
        saveMCPFile: expect.any(Function),
      }),
    );
  });

  it('resolves destination collisions against live and earlier MCP files and uploads to the advertised path', async () => {
    const req = makeReq();
    const existingLive: TFile = {
      file_id: 'live-invoice-1',
      filename: 'invoice.pdf',
      filepath: '/uploads/user-1/live-invoice-1__invoice.pdf',
      user: 'user-1',
      tenantId: 'tenant-1',
      type: 'application/pdf',
      bytes: BINARY_PDF.byteLength,
      source: FileSources.local,
      context: FileContext.message_attachment,
      embedded: false,
      usage: 0,
      object: 'file',
      llmDeliveryPath: 'none',
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: 'user-1',
          storage_session_id: 'sess-live',
          file_id: 'code-live-invoice-1',
          sandboxFilename: 'invoice.pdf',
          executionProfile: 'default',
        },
      },
    };
    const ctx: ProvisionToolContext = {
      tool_resources: {
        [EToolResources.execute_code]: { files: [existingLive] },
      },
    };
    const agentToolContexts = new Map<string, ProvisionToolContext>([['agent-1', ctx]]);
    const transferCtx = await resolveMCPFileTransferContext({
      req,
      agentId: 'agent-1',
      agentToolKeys: [Tools.execute_code],
      provisionContext: ctx,
      provisionContexts: agentToolContexts,
      checkCapability: jest.fn(async () => true),
      checkRunCodePermission: jest.fn(async () => true),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: async ({ fileName }) => `/uploads/user-1/${fileName}`,
      }),
      createFile: async (data) => ({
        object: 'file',
        embedded: false,
        usage: 0,
        ...data,
      }),
      fileRecordExists: async () => true,
      getRetentionExpiry: async () => ({}),
    });
    expect(transferCtx?.reserveMCPFileDestination).toBeDefined();

    const makeCallResult = (): t.MCPToolCallResponse => ({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///mail/invoice.pdf',
            mimeType: 'application/pdf',
            blob: BINARY_PDF.toString('base64'),
          },
        },
      ],
    });

    const firstOutcomes = await transferMCPToolResources({
      result: makeCallResult(),
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'mail',
      toolName: 'fetch',
      saveFile: transferCtx!.saveMCPFile,
      reserveDestination: transferCtx!.reserveMCPFileDestination,
    });
    const secondOutcomes = await transferMCPToolResources({
      result: makeCallResult(),
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'mail',
      toolName: 'fetch',
      saveFile: transferCtx!.saveMCPFile,
      reserveDestination: transferCtx!.reserveMCPFileDestination,
    });

    const first = firstOutcomes.get(0);
    const second = secondOutcomes.get(0);
    expect(first?.status).toBe('transferred');
    expect(second?.status).toBe('transferred');
    if (first?.status !== 'transferred' || second?.status !== 'transferred') {
      throw new Error('Expected both transfers to succeed');
    }
    expect(first.sandboxFilename).toMatch(/^invoice-[a-f0-9]{6}\.pdf$/);
    expect(second.sandboxFilename).toMatch(/^invoice-[a-f0-9]{6}\.pdf$/);
    expect(second.sandboxFilename).not.toBe(first.sandboxFilename);

    const queueGeneratedFile = createGeneratedFileQueue({ agentToolContexts });
    queueGeneratedFile(Promise.resolve(first.file), { agentId: 'agent-1' });
    queueGeneratedFile(Promise.resolve(second.file), { agentId: 'agent-1' });

    const uploadedNames: string[] = [];
    const provisionFiles = createProvisionFilesCallback({
      req,
      fileStorage: createFakeFileStorage(),
      agentToolContexts,
      provisionToCodeEnv: async ({ file, sandboxFilename }) => {
        const name = sandboxFilename ?? file.filename ?? file.file_id;
        uploadedNames.push(name);
        const ref = {
          kind: 'user' as const,
          id: 'user-1',
          storage_session_id: 'sess-live',
          file_id: `code-${file.file_id}`,
          sandboxFilename: name,
          executionProfile: 'default' as const,
        };
        return {
          referenceSet: { codeEnvRef: ref },
          refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
          sandboxFilename: name,
        };
      },
      provisionToVectorDB: jest.fn(),
      updateFile: jest.fn(async () => undefined),
      updateCodeEnvRef: jest.fn(async () => undefined),
      addEmbeddedEntity: jest.fn(async () => undefined),
    });

    const codeFiles = await provisionFiles([Tools.execute_code], 'agent-1');
    expect(uploadedNames.sort()).toEqual([first.sandboxFilename, second.sandboxFilename].sort());
    expect(codeFiles.map((entry) => entry.name).sort()).toEqual(
      [first.sandboxFilename, second.sandboxFilename].sort(),
    );
  });

  it('uses the initialized provisionContext codeExecutionContext over a managed batch fallback', async () => {
    const resolved = await resolveMCPFileTransferContext({
      req: makeReq(),
      agentToolKeys: [Tools.execute_code],
      codeExecutionContext: { environmentType: 'managed' },
      provisionContext: {
        codeExecutionContext: {
          environmentType: 'attached',
          codeWorkspace: { id: 'ws-init', name: 'workspace' } as never,
        },
      },
      checkCapability: jest.fn(async () => true),
      checkRunCodePermission: jest.fn(async () => true),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({ saveBuffer: jest.fn() }),
      createFile: jest.fn(),
      fileRecordExists: jest.fn(async () => false),
      getRetentionExpiry: jest.fn(async () => ({})),
    });

    expect(resolved?.sandboxDirectory).toBe('$LIBRECHAT_CODE_DATA_DIR');
  });

  it('enforces endpoint totalSizeLimit across existing attachments and consecutive MCP transfers', async () => {
    const threeMb = Buffer.concat([BINARY_PDF, Buffer.alloc(3 * 1024 * 1024, 0x41)]);
    const existingAttachment: TFile = {
      file_id: 'existing-1',
      filename: 'prior.pdf',
      filepath: '/uploads/user-1/existing-1__prior.pdf',
      user: 'user-1',
      tenantId: 'tenant-1',
      type: 'application/pdf',
      bytes: 1.5 * 1024 * 1024,
      source: FileSources.local,
      context: FileContext.message_attachment,
      embedded: false,
      usage: 0,
      object: 'file',
      llmDeliveryPath: 'none',
    };
    const provisionContext: ProvisionToolContext = {
      tool_resources: {
        [EToolResources.execute_code]: { files: [existingAttachment] },
      },
    };
    const req = makeReq({
      config: {
        fileStrategy: FileSources.local,
        fileConfig: {
          endpoints: {
            agents: {
              fileSizeLimit: 10,
              totalSizeLimit: 5,
            },
          },
        },
        mcpSettings: {
          fileTransfer: {
            enabled: true,
            maxFiles: 10,
            maxFileBytes: 20 * 1024 * 1024,
            maxTotalBytes: 50 * 1024 * 1024,
          },
        },
      } as unknown as ServerRequest['config'],
    });

    const saveBuffer = jest.fn(async ({ fileName }) => `/uploads/user-1/${fileName}`);
    const createFile = jest.fn(async (data) => ({
      object: 'file',
      embedded: false,
      usage: 0,
      ...data,
    }));
    const saveMCPFile = createMCPFileTransferSaver({
      req,
      endpoint: 'agents',
      provisionContext,
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({ saveBuffer, deleteFile: jest.fn(async () => undefined) }),
      createFile,
      fileRecordExists: async () => true,
      getRetentionExpiry: async () => ({}),
    });

    const outcomes = await transferMCPToolResources({
      result: {
        content: [
          {
            type: 'resource',
            resource: {
              uri: 'file:///first.pdf',
              mimeType: 'application/pdf',
              blob: threeMb.toString('base64'),
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'file:///second.pdf',
              mimeType: 'application/pdf',
              blob: threeMb.toString('base64'),
            },
          },
        ],
      },
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'mail',
      toolName: 'download',
      saveFile: saveMCPFile,
    });

    expect(saveBuffer).toHaveBeenCalledTimes(1);
    expect(outcomes.get(0)?.status).toBe('transferred');
    expect(outcomes.get(1)).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('exceeds endpoint totalSizeLimit'),
    });
  });

  it('persists reserved destinations across reload before first code execution and releases on failure', async () => {
    const req = makeReq();
    const provisionContext: ProvisionToolContext = {};
    const savedRecords: TFile[] = [];
    let failNextCreate = true;

    const createFile = jest.fn(async (data: Record<string, unknown>) => {
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error('transient db write failure');
      }
      const record = {
        object: 'file',
        embedded: false,
        usage: 0,
        createdAt: new Date(1_700_000_000_000 + savedRecords.length * 1000).toISOString(),
        updatedAt: new Date(1_700_000_000_000 + savedRecords.length * 1000).toISOString(),
        ...data,
      } as TFile;
      savedRecords.push(record);
      return record;
    });

    const resolved = await resolveMCPFileTransferContext({
      req,
      agentId: 'agent-1',
      agentToolKeys: [Tools.execute_code],
      provisionContext,
      provisionContexts: new Map([['agent-1', provisionContext]]),
      checkCapability: jest.fn(async () => true),
      checkRunCodePermission: jest.fn(async () => true),
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: jest.fn(async ({ fileName }) => `/uploads/user-1/${fileName}`),
        deleteFile: jest.fn(async () => undefined),
      }),
      createFile,
      fileRecordExists: jest.fn(async () => false),
      getRetentionExpiry: jest.fn(async () => ({})),
    });
    expect(resolved).toBeDefined();

    const makeTransferResult = (suffix: string) => ({
      content: [
        {
          type: 'resource' as const,
          resource: {
            uri: 'file:///docs/invoice.pdf',
            mimeType: 'application/pdf',
            blob: Buffer.concat([BINARY_PDF, Buffer.from(suffix, 'utf8')]).toString('base64'),
          },
        },
      ],
    });

    // First attempt fails at createFile: its reservation must be released so the retry claims invoice.pdf.
    const failedOutcome = await transferMCPToolResources({
      result: makeTransferResult('attempt-0'),
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile: resolved!.saveMCPFile,
      reserveDestination: resolved!.reserveMCPFileDestination,
    });
    expect(failedOutcome.get(0)?.status).toBe('rejected');

    const firstOutcome = await transferMCPToolResources({
      result: makeTransferResult('first'),
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile: resolved!.saveMCPFile,
      reserveDestination: resolved!.reserveMCPFileDestination,
    });
    const secondOutcome = await transferMCPToolResources({
      result: makeTransferResult('second'),
      policy: resolveMCPFileTransferPolicy({ enabled: true }),
      serverName: 'docs',
      toolName: 'fetch',
      saveFile: resolved!.saveMCPFile,
      reserveDestination: resolved!.reserveMCPFileDestination,
    });

    const first = firstOutcome.get(0);
    const second = secondOutcome.get(0);
    expect(first?.status).toBe('transferred');
    expect(second?.status).toBe('transferred');
    if (first?.status !== 'transferred' || second?.status !== 'transferred') {
      throw new Error('Expected both transfers to succeed');
    }

    expect(first.sandboxFilename).toBe('invoice.pdf');
    expect(second.sandboxFilename).not.toBe('invoice.pdf');
    expect(first.file.metadata?.mcpFileTransfer?.sandboxFilename).toBe('invoice.pdf');
    expect(second.file.metadata?.mcpFileTransfer?.sandboxFilename).toBe(second.sandboxFilename);

    // Simulate conversation reload BEFORE either file is provisioned to the code sandbox.
    const reloaded = await primeResources({
      req,
      appConfig: req.config,
      getFiles: jest.fn(async () => savedRecords),
      requestFileSet: new Set(),
      attachments: Promise.resolve(savedRecords),
      tool_resources: {},
      enabledToolResources: new Set([EToolResources.execute_code]),
      checkSessionsAlive: jest.fn(async () => new Set<string>()),
      loadCodeApiKey: jest.fn(async () => 'code-api-key'),
    });

    expect(reloaded.provisionState?.codeEnvDestinations?.get(first.file.file_id)).toBe(
      'invoice.pdf',
    );
    expect(reloaded.provisionState?.codeEnvDestinations?.get(second.file.file_id)).toBe(
      second.sandboxFilename,
    );

    const reloadedAgent = {
      id: 'agent-1',
      fileConsumers: { executeCode: true, fileSearch: false },
      provisionState: reloaded.provisionState,
      tool_resources: reloaded.tool_resources,
      dynamicToolContextMap: {} as Record<string, unknown>,
    };
    prepareQueuedCodeFileContext(reloadedAgent, [reloadedAgent], 'user-1', false);

    expect(reloadedAgent.provisionState?.codeEnvDestinations?.get(first.file.file_id)).toBe(
      'invoice.pdf',
    );
    expect(reloadedAgent.provisionState?.codeEnvDestinations?.get(second.file.file_id)).toBe(
      second.sandboxFilename,
    );

    const planned = planCodeFileUploads({
      context: reloadedAgent,
      contexts: [reloadedAgent],
      agentId: 'agent-1',
      userId: 'user-1',
      useAdvertisedNames: true,
    });
    expect(new Map(planned.map((entry) => [entry.file.file_id, entry.destination]))).toEqual(
      new Map([
        [first.file.file_id, 'invoice.pdf'],
        [second.file.file_id, second.sandboxFilename],
      ]),
    );
  });

  it('disambiguates colliding persisted destinations from independent subagents on reload', async () => {
    const req = makeReq();
    const makeSubagentFile = (id: string, ts: number): TFile => ({
      file_id: id,
      filename: 'invoice.pdf',
      filepath: `/uploads/user-1/${id}__invoice.pdf`,
      user: 'user-1',
      tenantId: 'tenant-1',
      type: 'application/pdf',
      bytes: BINARY_PDF.byteLength,
      source: FileSources.local,
      context: FileContext.message_attachment,
      embedded: false,
      usage: 0,
      object: 'file',
      llmDeliveryPath: 'none',
      createdAt: new Date(ts).toISOString(),
      updatedAt: new Date(ts).toISOString(),
      metadata: {
        destinationChosen: true,
        codeDestination: true,
        mcpFileTransfer: {
          serverName: 'docs',
          toolName: 'fetch',
          sha256: 'a'.repeat(64),
          sandboxFilename: 'invoice.pdf',
        },
      },
    });

    const subA = makeSubagentFile('sub-file-a', 1_700_000_001_000);
    const subB = makeSubagentFile('sub-file-b', 1_700_000_002_000);

    const reloaded = await primeResources({
      req,
      appConfig: req.config,
      getFiles: jest.fn(async () => [subA, subB]),
      requestFileSet: new Set(),
      attachments: Promise.resolve([subA, subB]),
      tool_resources: {},
      enabledToolResources: new Set([EToolResources.execute_code]),
      checkSessionsAlive: jest.fn(async () => new Set<string>()),
      loadCodeApiKey: jest.fn(async () => 'code-api-key'),
    });

    const planned = planCodeFileUploads({
      context: {
        provisionState: reloaded.provisionState,
        tool_resources: reloaded.tool_resources,
      },
      contexts: [
        {
          provisionState: reloaded.provisionState,
          tool_resources: reloaded.tool_resources,
        },
      ],
      agentId: 'agent-1',
      userId: 'user-1',
      useAdvertisedNames: true,
    });

    const destinations = planned.map((entry) => entry.destination);
    expect(destinations).toHaveLength(2);
    expect(new Set(destinations).size).toBe(2);
    expect(destinations).toContain('invoice.pdf');
  });

  it('bounds multibyte sandbox filenames to 255 UTF-8 bytes while preserving extension and dedup suffix', () => {
    const used = new Set<string>();
    const longUri = `file:///reports/${encodeURIComponent(`${'報'.repeat(100)}.pdf`)}`;

    const first = deriveMCPResourceFilename(longUri, 'application/pdf', 0, used);
    const second = deriveMCPResourceFilename(longUri, 'application/pdf', 1, used);

    expect(first.endsWith('.pdf')).toBe(true);
    expect(second.endsWith('-2.pdf')).toBe(true);
    expect(Buffer.byteLength(first, 'utf8')).toBeLessThanOrEqual(255);
    expect(Buffer.byteLength(second, 'utf8')).toBeLessThanOrEqual(255);
    expect(first).not.toBe(second);
  });

  it('preserves droppedReason when emitting a2a_dropped_file attachments through Responses API', async () => {
    const artifactPromises: Promise<unknown>[] = [];
    const emitted: unknown[] = [];

    enqueueMCPFileArtifacts({
      artifact: {
        a2a_dropped_files: [{ filename: 'huge.zip', reason: 'too_large' }],
      },
      metadata: { run_id: 'msg-1', thread_id: 'conv-1', agentId: 'agent-1' },
      toolCallId: 'call-a2a-1',
      artifactPromises,
      emit: createMCPResponsesAttachmentEmitter({
        res: {},
        tracker: {},
        metadata: { run_id: 'msg-1', thread_id: 'conv-1' },
        toolCallId: 'call-a2a-1',
        isStreamWritable: () => true,
        buildResponsesAttachment: toAttachmentData,
        writeResponsesAttachment: (_res, _tracker, attachment) => {
          emitted.push(attachment);
        },
      }),
    });

    await Promise.all(artifactPromises);
    expect(emitted).toEqual([
      expect.objectContaining({
        type: A2A_DROPPED_FILE_TYPE,
        filename: 'huge.zip',
        droppedReason: 'too_large',
        tool_call_id: 'call-a2a-1',
      }),
    ]);
  });
});
