import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  AgentCapabilities,
  EToolResources,
  FileContext,
  FileSources,
  Tools,
  agentsEndpointSchema,
  resolveMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type { Agent, CodeEnvRef, TFile } from 'librechat-data-provider';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { ProvisionToolContext } from '../../../../packages/api/src/files/provision/callback';
import type { RunFileToolContext } from '../../../../packages/api/src/agents/files/host';
import type { ServerRequest } from '../../../../packages/api/src/types';
import type * as t from '../../../../packages/api/src/mcp/types';
import {
  createMCPFileTransferSaver,
  deriveMCPResourceFilename,
  enqueueMCPFileArtifacts,
  resolveMCPFileTransferContext,
  transferMCPToolResources,
} from '../../../../packages/api/src/mcp/fileTransfer';
import {
  createGeneratedFileQueue,
  createProvisionFilesCallback,
} from '../../../../packages/api/src/files/provision/callback';
import { createFileProvisionRecovery } from '../../../../packages/api/src/files/operations';
import { createRunFileHost } from '../../../../packages/api/src/agents/files/host';
import { primeResources } from '../../../../packages/api/src/agents/resources';
import { formatToolContent } from '../../../../packages/api/src/mcp/parsers';
import { loadMCPTools } from '../../../../packages/api/src/mcp/loading';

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
      endpoints: {
        agents: {
          capabilities: [
            AgentCapabilities.execute_code,
            AgentCapabilities.context,
            AgentCapabilities.subagents,
          ],
          fileSharing: agentsEndpointSchema.parse({ fileSharing: { enabled: true } }).fileSharing,
        },
      },
    },
    ...overrides,
  } as unknown as ServerRequest;
}

test('MCP binary attachments persist, advertise sandbox paths, and provision for execute_code in the same turn @scenario:mcp-binary-reaches-code-same-turn', async () => {
  const req = makeReq();
  const storedRecords = new Map<string, TFile>();
  const objectIdLike = (value: string) => ({ toString: () => value });

  const saveMCPFile = createMCPFileTransferSaver({
    req,
    endpoint: 'agents',
    getFileStrategy: () => FileSources.local,
    getStrategyFunctions: () => ({
      saveBuffer: async ({ fileName }) => `/uploads/user-1/${fileName}`,
      deleteFile: async () => undefined,
    }),
    createFile: async (data) => {
      const record = {
        object: 'file',
        embedded: false,
        usage: 0,
        ...data,
        _id: objectIdLike('65f000000000000000000010'),
        user: objectIdLike('user-1'),
      };
      storedRecords.set(String(data.file_id), {
        ...record,
        _id: '65f000000000000000000010',
        user: 'user-1',
      } as unknown as TFile);
      return record;
    },
    fileRecordExists: async ({ file_id }) => storedRecords.has(file_id),
    getRetentionExpiry: async () => ({}),
  });

  const result: t.MCPToolCallResponse = {
    content: [
      {
        type: 'resource',
        resource: {
          uri: 'file:///mail/invoice.pdf',
          mimeType: 'application/pdf',
          blob: BINARY_PDF.toString('base64'),
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'file:///mail/summary.pdf',
          mimeType: 'application/pdf',
          blob: SYNTHETIC_PDF.toString('base64'),
        },
      },
    ],
  };

  const fileTransfers = await transferMCPToolResources({
    result,
    policy: resolveMCPFileTransferPolicy({ enabled: true }),
    serverName: 'ms365',
    toolName: 'download-attachment',
    saveFile: saveMCPFile,
    conversationId: 'conv-1',
  });

  const [text, artifacts] = formatToolContent(result, 'openai', { fileTransfers });
  expect(text).toContain('Sandbox Path: /mnt/data/invoice.pdf');
  expect(text).toContain('Sandbox Path: /mnt/data/summary.pdf');
  expect(text).not.toContain('%PDF-1.4');
  expect(artifacts?.mcp_files).toHaveLength(2);
  expect(artifacts?.mcp_files?.[0]?.user).toBe('user-1');

  const ctx: ProvisionToolContext = {};
  const agentToolContexts = new Map<string, ProvisionToolContext>([['agent-1', ctx]]);
  const queueGeneratedFile = createGeneratedFileQueue({ agentToolContexts });
  const artifactPromises: Promise<unknown>[] = [];

  enqueueMCPFileArtifacts({
    artifact: artifacts,
    metadata: { run_id: 'msg-1', thread_id: 'conv-1', agentId: 'agent-1' },
    toolCallId: 'call-1',
    artifactPromises,
    queueGeneratedFile,
    emit: () => undefined,
  });
  await Promise.all(artifactPromises);

  const uploadedNames: string[] = [];
  const provisionFiles = createProvisionFilesCallback({
    req,
    agentToolContexts,
    fileStorage: {
      recovery: createFileProvisionRecovery(),
      acquireFileProvision: async () => true,
      releaseFileProvision: async () => true,
      commitFileProvision: async () => true,
    },
    provisionToCodeEnv: async ({ file, sandboxFilename }) => {
      const name = sandboxFilename ?? file.filename ?? file.file_id;
      uploadedNames.push(name);
      const ref: CodeEnvRef = {
        kind: 'user',
        id: 'user-1',
        storage_session_id: 'session-1',
        file_id: `code-${file.file_id}`,
        sandboxFilename: name,
        executionProfile: 'default',
      };
      return {
        referenceSet: { codeEnvRef: ref },
        refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
        sandboxFilename: name,
      };
    },
    provisionToVectorDB: async () => false,
    updateFile: async () => undefined,
    updateCodeEnvRef: async () => undefined,
    addEmbeddedEntity: async () => undefined,
  });

  const codeFiles = await provisionFiles([Tools.execute_code], 'agent-1');
  expect(uploadedNames.sort()).toEqual(['invoice.pdf', 'summary.pdf']);
  expect(codeFiles?.map((f) => f.name).sort()).toEqual(['invoice.pdf', 'summary.pdf']);

  // A subsequent MCP attachment sharing the name of an already-live file advertises and mounts
  // at the planner's collision-free suffixed destination rather than shadowing the old file.
  const collisionCtx: ProvisionToolContext = {
    tool_resources: {
      [EToolResources.execute_code]: {
        files: [
          {
            file_id: 'existing-live-invoice',
            filename: 'invoice.pdf',
            filepath: '/uploads/user-1/existing-live-invoice__invoice.pdf',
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
                storage_session_id: 'session-live',
                file_id: 'code-existing-live-invoice',
                sandboxFilename: 'invoice.pdf',
                executionProfile: 'default',
              },
            },
          },
        ],
      },
    },
  };
  const collisionContexts = new Map<string, ProvisionToolContext>([['agent-1', collisionCtx]]);
  const collisionTransfer = await resolveMCPFileTransferContext({
    req,
    agentId: 'agent-1',
    agentToolKeys: [Tools.execute_code],
    provisionContext: collisionCtx,
    provisionContexts: collisionContexts,
    checkCapability: async () => true,
    checkRunCodePermission: async () => true,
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
  const collisionResult: t.MCPToolCallResponse = {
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
  };
  const collisionOutcomes = await transferMCPToolResources({
    result: collisionResult,
    policy: resolveMCPFileTransferPolicy({ enabled: true }),
    serverName: 'ms365',
    toolName: 'download-attachment',
    saveFile: collisionTransfer!.saveMCPFile,
    reserveDestination: collisionTransfer!.reserveMCPFileDestination,
    conversationId: 'conv-1',
  });
  const collisionOutcome = collisionOutcomes.get(0);
  expect(collisionOutcome?.status).toBe('transferred');
  if (collisionOutcome?.status !== 'transferred') {
    throw new Error('Expected transferred outcome');
  }
  expect(collisionOutcome.sandboxFilename).toMatch(/^invoice-[a-f0-9]{6}\.pdf$/);
  const [collisionText, collisionArtifacts] = formatToolContent(collisionResult, 'openai', {
    fileTransfers: collisionOutcomes,
  });
  expect(collisionText).toContain(`Sandbox Path: /mnt/data/${collisionOutcome.sandboxFilename}`);

  const collisionQueue = createGeneratedFileQueue({ agentToolContexts: collisionContexts });
  const collisionPromises: Promise<unknown>[] = [];
  enqueueMCPFileArtifacts({
    artifact: collisionArtifacts,
    metadata: { run_id: 'msg-2', thread_id: 'conv-1', agentId: 'agent-1' },
    toolCallId: 'call-2',
    artifactPromises: collisionPromises,
    queueGeneratedFile: collisionQueue,
    emit: () => undefined,
  });
  await Promise.all(collisionPromises);

  const collisionUploaded: string[] = [];
  const provisionCollision = createProvisionFilesCallback({
    req,
    agentToolContexts: collisionContexts,
    fileStorage: {
      recovery: createFileProvisionRecovery(),
      acquireFileProvision: async () => true,
      releaseFileProvision: async () => true,
      commitFileProvision: async () => true,
    },
    provisionToCodeEnv: async ({ file, sandboxFilename }) => {
      const name = sandboxFilename ?? file.filename ?? file.file_id;
      collisionUploaded.push(name);
      const ref: CodeEnvRef = {
        kind: 'user',
        id: 'user-1',
        storage_session_id: 'session-live',
        file_id: `code-${file.file_id}`,
        sandboxFilename: name,
        executionProfile: 'default',
      };
      return {
        referenceSet: { codeEnvRef: ref },
        refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
        sandboxFilename: name,
      };
    },
    provisionToVectorDB: async () => false,
    updateFile: async () => undefined,
    updateCodeEnvRef: async () => undefined,
    addEmbeddedEntity: async () => undefined,
  });
  const collisionCodeFiles = await provisionCollision([Tools.execute_code], 'agent-1');
  expect(collisionUploaded).toEqual([collisionOutcome.sandboxFilename]);
  expect(collisionCodeFiles?.map((f) => f.name)).toEqual([collisionOutcome.sandboxFilename]);

  const attachedCtx = await resolveMCPFileTransferContext({
    req,
    agentToolKeys: [Tools.execute_code],
    codeExecutionContext: {
      environmentType: 'attached',
      codeWorkspace: { id: 'ws-1', name: 'project' } as never,
    },
    checkCapability: async () => true,
    checkRunCodePermission: async () => true,
    getFileStrategy: () => FileSources.local,
    getStrategyFunctions: () => ({ saveBuffer: async () => '/uploads/x' }),
    createFile: async (data) => data,
    fileRecordExists: async () => true,
    getRetentionExpiry: async () => ({}),
  });
  expect(attachedCtx?.sandboxDirectory).toBe('$LIBRECHAT_CODE_DATA_DIR');
  const [attachedText] = formatToolContent(result, 'openai', {
    fileTransfers,
    sandboxDirectory: attachedCtx?.sandboxDirectory,
  });
  expect(attachedText).toContain('Sandbox Path: $LIBRECHAT_CODE_DATA_DIR/invoice.pdf');
});

test('persisted MCP binary files survive reload and expired code sessions without re-delivering to LLM @scenario:mcp-binary-survives-reload-and-expiry', async () => {
  const req = makeReq();
  const emlFile: TFile = {
    file_id: 'mcp-eml-1',
    filename: 'message.eml',
    filepath: '/uploads/user-1/mcp-eml-1__message.eml',
    user: 'user-1',
    tenantId: 'tenant-1',
    type: 'message/rfc822',
    bytes: 256,
    source: FileSources.local,
    context: FileContext.message_attachment,
    embedded: false,
    usage: 0,
    object: 'file',
    llmDeliveryPath: 'none',
    metadata: {
      destinationChosen: true,
      codeDestination: true,
      mcpFileTransfer: {
        serverName: 'mail',
        toolName: 'get-eml',
        uri: 'file:///message.eml',
        sha256: createHash('sha256').update('raw-eml').digest('hex'),
      },
    },
  };

  const expiredPrimed = await primeResources({
    req,
    appConfig: req.config,
    getFiles: async () => [],
    requestFileSet: new Set([emlFile.file_id]),
    attachments: Promise.resolve([emlFile]),
    tool_resources: undefined,
    agentId: 'agent-1',
    enabledToolResources: new Set([EToolResources.execute_code]),
    codeRouteKey: 'default',
  });

  expect(expiredPrimed.provisionState?.codeEnvFiles.map((f) => f.file_id)).toEqual(['mcp-eml-1']);
  expect(expiredPrimed.attachments.find((f) => f.file_id === 'mcp-eml-1')?.llmDeliveryPath).toBe(
    'none',
  );

  const liveFile: TFile = {
    ...emlFile,
    metadata: {
      ...emlFile.metadata,
      codeEnvRef: {
        kind: 'user',
        id: 'user-1',
        storage_session_id: 'live-sess',
        file_id: 'code-eml-1',
        sandboxFilename: 'message.eml',
        executionProfile: 'default',
      },
    },
  };
  const livePrimed = await primeResources({
    req,
    appConfig: req.config,
    getFiles: async () => [],
    requestFileSet: new Set([liveFile.file_id]),
    attachments: Promise.resolve([liveFile]),
    tool_resources: undefined,
    agentId: 'agent-1',
    enabledToolResources: new Set([EToolResources.execute_code]),
    codeRouteKey: 'default',
  });
  expect(
    livePrimed.tool_resources?.[EToolResources.execute_code]?.files?.map((f) => f.file_id),
  ).toEqual(['mcp-eml-1']);
});

test('MCP file transfer policy guards, multi-MiB base64 validation, filename collision limits, and text fallback hold @scenario:mcp-binary-policy-and-guards', async () => {
  expect(resolveMCPFileTransferPolicy(undefined).enabled).toBe(false);
  expect(
    resolveMCPFileTransferPolicy(
      { enabled: true, allowedMimeTypes: ['application/pdf'] },
      { enabled: false },
    ).enabled,
  ).toBe(false);

  const used = new Set<string>();
  const longStem = 'x'.repeat(120);
  const first = deriveMCPResourceFilename(`file:///${longStem}.pdf`, 'application/pdf', 0, used);
  const second = deriveMCPResourceFilename(`file:///${longStem}.pdf`, 'application/pdf', 1, used);
  expect(first.length).toBeLessThanOrEqual(120);
  expect(second.length).toBeLessThanOrEqual(120);
  expect(second).not.toBe(first);
  expect(second).toMatch(/-2\.pdf$/);

  const largePdf = Buffer.concat([BINARY_PDF, Buffer.alloc(5 * 1024 * 1024, 0x41)]);
  let saveCount = 0;
  const result: t.MCPToolCallResponse = {
    content: [
      {
        type: 'resource',
        resource: {
          uri: 'file:///notes.txt',
          mimeType: 'text/plain',
          blob: Buffer.from('plain text stays inline', 'utf8').toString('base64'),
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'file:///bad.pdf',
          mimeType: 'application/pdf',
          blob: 'not-valid-base64!!!',
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'file:///big.pdf',
          mimeType: 'application/pdf',
          blob: largePdf.toString('base64'),
        },
      },
    ],
  };

  const outcomes = await transferMCPToolResources({
    result,
    policy: resolveMCPFileTransferPolicy({ enabled: true, allowedMimeTypes: ['application/pdf'] }),
    serverName: 'docs',
    toolName: 'fetch',
    saveFile: async ({ filename, mimeType, buffer }) => {
      saveCount += 1;
      return {
        file_id: `f-${saveCount}`,
        filename,
        type: mimeType,
        bytes: buffer.byteLength,
        filepath: `/uploads/user-1/${filename}`,
        user: 'user-1',
        source: FileSources.local,
        context: FileContext.message_attachment,
        embedded: false,
        usage: 0,
        object: 'file',
        llmDeliveryPath: 'none',
      };
    },
  });

  expect(saveCount).toBe(1);
  expect(outcomes.has(0)).toBe(false);
  expect(outcomes.get(1)).toEqual({ status: 'rejected', reason: 'invalid base64 encoding' });
  expect(outcomes.get(2)?.status).toBe('transferred');

  const [formatted] = formatToolContent(result, 'openai', { fileTransfers: outcomes });
  expect(formatted).toContain('plain text stays inline');
  expect(formatted).toContain('transfer rejected: invalid base64 encoding');
  expect(formatted).toContain('Sandbox Path: /mnt/data/big.pdf');

  let receivedTransfer: Record<string, unknown> | undefined;
  await loadMCPTools({
    userId: 'user-1',
    requestedTools: {
      docs: [{ type: 'all', toolKey: 'sys_mcp_docs', serverName: 'docs', config: {} }],
    },
    context: { agentTools: { keys: [Tools.execute_code] } },
    fileTransfer: {
      req: makeReq(),
      codeExecutionContext: { environmentType: 'managed' },
      checkCapability: async () => true,
      checkRunCodePermission: async () => true,
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({ saveBuffer: async () => '/uploads/x' }),
      createFile: async (data) => data,
      fileRecordExists: async () => true,
      getRetentionExpiry: async () => ({}),
    },
    getAvailableTools: async () => undefined,
    createTools: async (params) => {
      receivedTransfer = params as Record<string, unknown>;
      return [];
    },
    createTool: async () => null,
  });
  expect(receivedTransfer?.sandboxDirectory).toBe('/mnt/data');
  expect(typeof receivedTransfer?.saveMCPFile).toBe('function');
});

test('subagent MCP binary attachment reaches parent agent code provisioning in a shared-file run @scenario:mcp-binary-subagent-reaches-parent-code', async () => {
  const req = makeReq();
  const parentAgent = {
    id: 'parent',
    tools: [Tools.execute_code, EToolResources.context],
    subagents: {
      enabled: true,
      shareFiles: true,
      allowSelf: false,
      agent_ids: ['worker'],
    },
  } as unknown as Agent;
  const workerAgent = {
    id: 'worker',
    tools: ['fetch_mcp_mail'],
  } as unknown as Agent;

  const contexts = new Map<string, RunFileToolContext>([
    ['parent', { agent: parentAgent, codeEnvAvailable: true }],
    ['worker', { agent: workerAgent, codeEnvAvailable: false }],
  ]);

  const uploadedToParent: string[] = [];
  const host = createRunFileHost({
    req,
    contexts,
    createdAt: Date.now(),
    inputFileIds: new Set(),
    getInputs: () => [],
    loadFiles: async () => [],
    filterFiles: async ({ files }) => files,
    validateMessages: async () => undefined,
    encodeMessages: async () => [],
    listPublications: async () => [],
    snapshots: {
      capture: async () => ({ snapshotId: 's1', size: 1, sha256: 'a'.repeat(64) }),
      discard: async () => undefined,
      close: async () => undefined,
    },
    publish: async () => {
      throw new Error('unused');
    },
    emit: async () => undefined,
    provisioning: {
      fileStorage: {
        recovery: createFileProvisionRecovery(),
        acquireFileProvision: async () => true,
        releaseFileProvision: async () => true,
        commitFileProvision: async () => true,
      },
      provisionToCodeEnv: async ({ file, sandboxFilename }) => {
        const name = sandboxFilename ?? file.filename ?? file.file_id;
        uploadedToParent.push(name);
        const ref: CodeEnvRef = {
          kind: 'user',
          id: 'user-1',
          storage_session_id: 'shared-sess',
          file_id: `code-${file.file_id}`,
          sandboxFilename: name,
          executionProfile: 'default',
        };
        return {
          referenceSet: { codeEnvRef: ref },
          refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
          sandboxFilename: name,
        };
      },
      provisionToVectorDB: async () => false,
      updateFile: async () => undefined,
      updateCodeEnvRef: async () => undefined,
      addEmbeddedEntity: async () => undefined,
    },
  });

  try {
    const signal = new AbortController().signal;
    host.session.activate('run-1', 'conv-shared', ['parent']);
    const workerExec: SubagentExecutionContext = {
      rootRunId: 'run-1',
      hookSessionId: 'run-1',
      depth: 1,
      ancestry: [
        {
          subagentRunId: 'exec-worker-1',
          subagentType: 'worker',
          subagentKind: 'agent',
          subagentAgentId: 'worker',
          parentRunId: 'run-1',
          parentAgentId: 'parent',
          parentToolCallId: 'spawn-exec-worker-1',
        },
      ],
    };
    await host.session.prepare({
      executionContext: workerExec,
      memberAgentIds: ['worker'],
      signal,
      resumed: false,
    });

    const saved = await createMCPFileTransferSaver({
      req,
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => ({
        saveBuffer: async ({ fileName }) => `/uploads/user-1/${fileName}`,
        deleteFile: async () => undefined,
      }),
      createFile: async (data) => ({
        object: 'file',
        embedded: false,
        usage: 0,
        ...data,
        _id: { toString: () => '65f000000000000000000099' },
        user: { toString: () => 'user-1' },
      }),
      fileRecordExists: async () => true,
      getRetentionExpiry: async () => ({}),
    })({
      buffer: BINARY_PDF,
      filename: 'subagent-report.pdf',
      mimeType: 'application/pdf',
      sha256: createHash('sha256').update(BINARY_PDF).digest('hex'),
      serverName: 'mail',
      toolName: 'fetch',
      conversationId: 'conv-shared',
    });

    await host.deliverToolEnd(
      async () => undefined,
      {
        output: {
          name: 'fetch_mcp_mail',
          tool_call_id: 'tc-worker-1',
          artifact: { mcp_files: [saved] },
        },
      } as Parameters<typeof host.deliverToolEnd>[1],
      {
        executingAgentId: 'worker',
        executionContext: workerExec,
      },
    );

    const parentListed = await host.session.list('parent');
    expect(parentListed.files.map((entry) => entry.file_id)).toContain(saved.file_id);

    const completed = await host.session.complete(
      {
        executionContext: workerExec,
        memberAgentIds: ['worker'],
        signal,
        resumed: false,
      },
      { content: 'Fetched attachment.' },
    );
    expect(completed.content).toContain(saved.file_id);

    const parentFiles = await host.provision([Tools.execute_code], 'parent', signal);
    expect(uploadedToParent).toEqual(['subagent-report.pdf']);
    expect(parentFiles?.map((f) => f.name)).toEqual(['subagent-report.pdf']);
  } finally {
    await host.session.close();
  }
});
