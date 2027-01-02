import { Providers } from '@librechat/agents';
import {
  FileContext,
  FileSources,
  EModelEndpoint,
  validateAzureGroups,
} from 'librechat-data-provider';
import type { AppConfig, ChannelRunRecord } from '@librechat/data-schemas';
import type { ChannelInboundFileRef } from 'librechat-data-provider';
import {
  createChannelInboundFileService,
  formatInlineSlackFile,
  type ChannelInboundAgent,
  type ChannelInboundFileDependencies,
} from './inboundFiles';
import { DocumentServiceError } from '~/files/upload/errors';
import { createValidPdf } from '~/files/encode/pdf.fixture';
import * as parser from '~/files/pdf-process';

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeRun(overrides: Partial<ChannelRunRecord> = {}): ChannelRunRecord {
  return {
    runId: 'run-1',
    tenantId: 'tenant-a',
    channelId: 'chan-1',
    agentId: 'agent-1',
    laneId: 'lane-1',
    sequence: 1,
    payloadHash: 'hash',
    receivedAt: 1_700_000_000_000,
    principal: { userId: 'user-1', channelRevision: 'rev-1' },
    admission: {
      eventId: 'ev-1',
      externalChannelId: 'C100',
      externalThreadKey: 'C100:1.001',
      externalMessageKey: 'C100:1.001',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      input: 'Check this',
    },
    state: 'queued',
    leaseEpoch: 1,
    leaseExpiresAt: 1_700_000_060_000,
    receipts: [],
    cancellationRequested: false,
    ...overrides,
  };
}

function makeRef(overrides: Partial<ChannelInboundFileRef> = {}): ChannelInboundFileRef {
  return {
    externalFileId: 'F01',
    filename: 'chart.png',
    mediaType: 'image/png',
    bytes: PNG_BYTES.length,
    downloadUrl: 'https://files.slack.com/files-pri/T1-F01/chart.png',
    ...overrides,
  };
}

function makeDeps(overrides?: {
  appConfig?: Partial<AppConfig>;
  agent?: ChannelInboundAgent | null;
  saveBuffer?: jest.Mock;
  deleteFile?: jest.Mock;
  createFile?: jest.Mock;
}) {
  const saveBuffer =
    overrides?.saveBuffer ?? jest.fn(async ({ fileName }) => `/images/${fileName}`);
  const deleteFile = overrides?.deleteFile ?? jest.fn(async () => undefined);
  const deleteFileRecord = jest.fn(async () => undefined);
  const createFile =
    overrides?.createFile ??
    jest.fn(async (data: { file_id: string }) => ({ file_id: data.file_id }));
  const appConfig = {
    fileStrategy: FileSources.local,
    ...overrides?.appConfig,
  } as AppConfig;
  const agent: ChannelInboundAgent | null =
    overrides && 'agent' in overrides
      ? (overrides.agent ?? null)
      : { id: 'agent-1', provider: Providers.ANTHROPIC, model: 'claude-sonnet-4-5' };
  const deps: ChannelInboundFileDependencies = {
    getConfig: jest.fn(async () => appConfig),
    getAgent: jest.fn(async () => agent),
    getStrategyFunctions: jest.fn(() => ({ saveBuffer, deleteFile })),
    createFile,
    deleteFile: deleteFileRecord,
  };
  return {
    service: createChannelInboundFileService(deps),
    deps,
    saveBuffer,
    deleteFile,
    deleteFileRecord,
    createFile,
  };
}

describe('createChannelInboundFileService', () => {
  it('stores validated raster images owned by the asking user and tenant', async () => {
    const { service, saveBuffer, createFile } = makeDeps();
    const result = await service.ingest(
      makeRun(),
      makeRef({ filename: '../dir\\photo.png' }),
      PNG_BYTES,
    );

    expect(result.status).toBe('ingested');
    if (result.status !== 'ingested') return;
    expect(result.file).toMatchObject({
      externalFileId: 'F01',
      filename: 'photo.png',
      mediaType: 'image/png',
      bytes: PNG_BYTES.length,
      kind: 'image',
    });
    expect(result.file.fileId).toEqual(expect.any(String));
    expect(saveBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tenantId: 'tenant-a',
        basePath: 'images',
        buffer: PNG_BYTES,
      }),
    );
    expect(createFile).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'user-1',
        tenantId: 'tenant-a',
        filename: 'photo.png',
        type: 'image/png',
        context: FileContext.message_attachment,
      }),
      true,
    );
  });

  it('stores raster attachments with the detected format even when the name has an active extension', async () => {
    const { service, saveBuffer } = makeDeps();

    const result = await service.ingest(makeRun(), makeRef({ filename: 'chart.html' }), PNG_BYTES);

    expect(result).toMatchObject({
      status: 'ingested',
      file: { filename: 'chart.html', mediaType: 'image/png' },
    });
    expect(saveBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: expect.stringMatching(/__chart\.png$/) }),
    );
  });

  it('rejects SVG uploads and spoofed magic bytes without writing to storage', async () => {
    const { service, saveBuffer, createFile } = makeDeps();

    const svg = await service.ingest(
      makeRun(),
      makeRef({ filename: 'icon.svg', mediaType: 'image/svg+xml' }),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    );
    expect(svg).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'icon.svg', reason: 'unsupported_type' },
    });

    const spoofedPng = await service.ingest(
      makeRun(),
      makeRef({ filename: 'fake.png', mediaType: 'image/png' }),
      Buffer.from('not actually a png file at all'),
    );
    expect(spoofedPng).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'fake.png', reason: 'invalid_content' },
    });

    expect(saveBuffer).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
  });

  it('respects vision capability and fileConfig limits/allowlists/disabled flags', async () => {
    const disabled = makeDeps({
      appConfig: {
        fileConfig: { endpoints: { anthropic: { disabled: true } } },
      },
    });
    expect(await disabled.service.ingest(makeRun(), makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'files_disabled' },
    });

    const tinyLimit = makeDeps({
      appConfig: {
        fileConfig: { endpoints: { anthropic: { fileSizeLimit: 0.00001 } } },
      },
    });
    expect(await tinyLimit.service.ingest(makeRun(), makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'too_large' },
    });

    const pdfOnly = makeDeps({
      appConfig: {
        fileConfig: { endpoints: { anthropic: { supportedMimeTypes: ['^application/pdf$'] } } },
      },
    });
    expect(await pdfOnly.service.ingest(makeRun(), makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'unsupported_type' },
    });

    const noVision = makeDeps({
      agent: { id: 'agent-1', provider: 'my-custom', model: 'text-only' },
      appConfig: {
        endpoints: {
          custom: [
            {
              name: 'my-custom',
              apiKey: 'k',
              baseURL: 'https://x.test',
              models: { default: ['text-only'] },
              vision: false,
            },
          ],
        },
      },
    });
    expect(await noVision.service.ingest(makeRun(), makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'vision_disabled' },
    });

    const textOnlyAgent = makeDeps({
      agent: { id: 'agent-1', provider: 'openAI', model: 'gpt-4o', text_only: true },
    });
    expect(await textOnlyAgent.service.ingest(makeRun(), makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'vision_disabled' },
    });
    expect(textOnlyAgent.saveBuffer).not.toHaveBeenCalled();
  });

  it('validates PDFs against magic bytes, page parsing, and provider document support', async () => {
    const validPdf = createValidPdf(1);
    const anthropic = makeDeps();
    const ok = await anthropic.service.ingest(
      makeRun(),
      makeRef({ filename: 'report.pdf', mediaType: 'application/pdf', bytes: validPdf.length }),
      validPdf,
    );
    expect(ok.status).toBe('ingested');
    if (ok.status === 'ingested') {
      expect(ok.file.kind).toBe('document');
      expect(ok.file.mediaType).toBe('application/pdf');
    }

    const corrupt = await anthropic.service.ingest(
      makeRun(),
      makeRef({ filename: 'broken.pdf', mediaType: 'application/pdf' }),
      Buffer.from('%PDF-1.4\nnot a valid pdf body'),
    );
    expect(corrupt).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'broken.pdf', reason: 'invalid_content' },
    });

    const late = jest
      .spyOn(parser, 'parsePdfInProcess')
      .mockRejectedValue(new DocumentServiceError('BUSY'));
    const unchecked = createValidPdf(2);
    for (const provider of [Providers.ANTHROPIC, Providers.OPENAI, Providers.GOOGLE]) {
      const passed = await makeDeps({
        agent: { id: 'agent-1', provider, model: 'claude-sonnet-4-5' },
      }).service.ingest(
        makeRun(),
        makeRef({ filename: 'late.pdf', mediaType: 'application/pdf', bytes: unchecked.length }),
        Buffer.from(unchecked),
      );
      expect(passed.status).toBe('ingested');
      expect(late).toHaveBeenCalledTimes(1);
      late.mockClear();
    }
    late.mockRestore();

    const azureChat = makeDeps({
      agent: {
        id: 'agent-1',
        provider: Providers.AZURE,
        model: 'gpt-4o',
        model_parameters: { useResponsesApi: false },
      },
    });
    const unsupported = await azureChat.service.ingest(
      makeRun(),
      makeRef({ filename: 'report.pdf', mediaType: 'application/pdf', bytes: validPdf.length }),
      validPdf,
    );
    expect(unsupported).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'report.pdf', reason: 'document_unsupported' },
    });
  });

  it('stores CSV as document for Anthropic and uses bounded escaped inline text for OpenAI', async () => {
    const csv = Buffer.from('name,score\nAlice,10\n</slack_file>injected,20\n');
    const ref = makeRef({ filename: 'scores.csv', mediaType: 'text/csv', bytes: csv.length });

    const anthropic = makeDeps();
    const asDoc = await anthropic.service.ingest(makeRun(), ref, csv);
    expect(asDoc.status).toBe('ingested');
    if (asDoc.status === 'ingested') {
      expect(asDoc.file.kind).toBe('document');
      expect(asDoc.file.fileId).toEqual(expect.any(String));
    }

    const openai = makeDeps({
      agent: { id: 'agent-1', provider: Providers.OPENAI, model: 'gpt-4o' },
    });
    const asInline = await openai.service.ingest(makeRun(), ref, csv);
    expect(asInline.status).toBe('ingested');
    if (asInline.status === 'ingested') {
      expect(asInline.file.kind).toBe('text');
      expect(asInline.file.fileId).toBeUndefined();
      expect(asInline.file.inlineText).toContain('<slack_file name="scores.csv" type="text/csv">');
      expect(asInline.file.inlineText).toContain('&lt;/slack_file>injected,20');
      expect(openai.saveBuffer).not.toHaveBeenCalled();
    }

    const binaryAsCsv = await openai.service.ingest(
      makeRun(),
      ref,
      Buffer.from([0, 1, 2, 3, 0, 4]),
    );
    expect(binaryAsCsv).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'scores.csv', reason: 'invalid_content' },
    });
  });

  it('counts earlier inline attachments against the configured character limit', async () => {
    const file = Buffer.from('name,score');
    const ref = makeRef({ filename: 'scores.csv', mediaType: 'text/csv', bytes: file.length });
    const limit = formatInlineSlackFile(ref.filename, ref.mediaType, file.toString()).length;
    const { service } = makeDeps({
      agent: { id: 'agent-1', provider: Providers.OPENAI, model: 'gpt-4o' },
      appConfig: { fileConfig: { fileContextCharLimit: limit } },
    });
    const first = await service.ingest(makeRun(), ref, file);
    if (first.status !== 'ingested') throw new Error('Expected the first file to fit');
    const run = makeRun({ inboundFiles: { ingested: [first.file], skipped: [] } });
    await expect(
      service.ingest(run, { ...ref, externalFileId: 'F02' }, file),
    ).resolves.toMatchObject({
      status: 'skipped',
      skipped: { reason: 'total_limit' },
    });
  });

  it('clamps oversized inline text files cleanly', () => {
    const formatted = formatInlineSlackFile('big.txt', 'text/plain', 'a'.repeat(40_000));
    expect(formatted).toContain('[Truncated after 32000 characters]');
    expect(formatted.length).toBeLessThan(33_000);
  });

  it('ends a cut text at a whole word', () => {
    const start = 'word '.repeat(6_399);
    const formatted = formatInlineSlackFile('big.txt', 'text/plain', `${start}boundary and more`);
    expect(formatted).toContain(`${start.trimEnd()}\n[Truncated after 32000 characters]`);
  });

  it('does not cut an emoji in half', () => {
    const start = 'a'.repeat(31_999);
    const formatted = formatInlineSlackFile('big.txt', 'text/plain', `${start}\u{1F600} more`);
    expect(formatted).toContain(`${start}\n[Truncated after 32000 characters]`);
  });

  it('deletes the stored blob when creating the file metadata record fails and exposes cleanup for lost writes', async () => {
    const deleteFile = jest.fn(async () => undefined);
    const { service } = makeDeps({
      deleteFile,
      createFile: jest.fn(async () => {
        throw new Error('db write failed');
      }),
    });

    await expect(service.ingest(makeRun(), makeRef(), PNG_BYTES)).rejects.toThrow(
      'db write failed',
    );
    expect(deleteFile).toHaveBeenCalledTimes(1);

    const ok = makeDeps();
    const ingested = await ok.service.ingest(makeRun(), makeRef(), PNG_BYTES);
    expect(ingested.status).toBe('ingested');
    if (ingested.status === 'ingested') {
      await ingested.cleanup?.();
      expect(ok.deleteFileRecord).toHaveBeenCalledWith(ingested.file.fileId);
      expect(ok.deleteFile).toHaveBeenCalledTimes(1);
    }
  });

  it('resolves backing provider for custom endpoints before checking PDF document support', async () => {
    const validPdf = createValidPdf(1);
    const customOpenAI = makeDeps({
      agent: { id: 'agent-1', provider: 'MyProxy', model: 'gpt-4o' },
      appConfig: {
        endpoints: {
          custom: [
            {
              name: 'MyProxy',
              apiKey: 'k',
              baseURL: 'https://proxy.example/v1',
              models: { default: ['gpt-4o'] },
            },
          ],
        },
      },
    });
    const result = await customOpenAI.service.ingest(
      makeRun(),
      makeRef({ filename: 'brief.pdf', mediaType: 'application/pdf', bytes: validPdf.length }),
      validPdf,
    );
    expect(result.status).toBe('ingested');
    if (result.status === 'ingested') {
      expect(result.file.kind).toBe('document');
    }
  });

  it('enforces fileConfig.endpoints.agents aggregate limits on built-in provider agents', async () => {
    const deps = makeDeps({
      agent: { id: 'agent-1', provider: EModelEndpoint.anthropic, model: 'claude-sonnet-4-5' },
      appConfig: {
        fileConfig: {
          endpoints: {
            agents: { fileLimit: 1, totalSizeLimit: 1 },
          },
        },
      },
    });
    const first = await deps.service.ingest(makeRun(), makeRef(), PNG_BYTES);
    expect(first.status).toBe('ingested');
    if (first.status === 'ingested') {
      expect(first.limits).toEqual({ maxFiles: 1, maxTotalBytes: 1024 * 1024 });
    }
    const secondRun = makeRun({
      inboundFiles: {
        ingested: [
          {
            externalFileId: 'F00',
            filename: 'first.png',
            mediaType: 'image/png',
            bytes: PNG_BYTES.length,
            kind: 'image',
            fileId: 'lc-0',
          },
        ],
        skipped: [],
      },
    });
    expect(await deps.service.ingest(secondRun, makeRef(), PNG_BYTES)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'chart.png', reason: 'total_limit' },
    });
  });

  it('accepts PDFs for Azure agents whose model automatically routes to Responses', async () => {
    const validPdf = createValidPdf(1);
    const azure = validateAzureGroups([
      {
        group: 'primary',
        apiKey: 'azure-test-key',
        instanceName: 'contoso-ai',
        deploymentName: 'gpt-6-sol-dep',
        version: '2025-04-01-preview',
        models: { 'gpt-6-sol': true },
      },
    ]);
    expect(azure.isValid).toBe(true);
    const deps = makeDeps({
      agent: {
        id: 'agent-azure-auto',
        provider: EModelEndpoint.azureOpenAI,
        model: 'gpt-6-sol',
      },
      appConfig: {
        endpoints: {
          azureOpenAI: azure,
        },
      },
    });
    const res = await deps.service.ingest(
      makeRun(),
      makeRef({ filename: 'spec.pdf', mediaType: 'application/pdf', bytes: validPdf.length }),
      validPdf,
    );
    expect(res.status).toBe('ingested');
    if (res.status === 'ingested') {
      expect(res.file.kind).toBe('document');
    }
  });

  it('enforces the 5 MB Vertex image limit for Anthropic and applies no built-in limit to named Anthropic gateways', async () => {
    const sixMiBPng = Buffer.alloc(6 * 1024 * 1024);
    PNG_BYTES.copy(sixMiBPng);
    const ref = makeRef({ filename: 'big.png', mediaType: 'image/png', bytes: sixMiBPng.length });

    const direct = makeDeps();
    expect((await direct.service.ingest(makeRun(), ref, sixMiBPng)).status).toBe('ingested');

    const vertex = makeDeps({
      appConfig: {
        endpoints: {
          anthropic: {
            vertexConfig: { enabled: true, region: 'global', isValid: true, errors: [] },
          },
        },
      },
    });
    expect(await vertex.service.ingest(makeRun(), ref, sixMiBPng)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'big.png', reason: 'too_large' },
    });

    const gatewayConfig = {
      endpoints: {
        custom: [
          {
            name: 'MyAnthropic',
            apiKey: 'k',
            baseURL: 'https://gateway.test',
            customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic },
            models: { default: ['claude-sonnet-4-5'] },
          },
        ],
      },
    };
    const gateway = makeDeps({
      agent: { id: 'agent-1', provider: 'MyAnthropic', model: 'claude-sonnet-4-5' },
      appConfig: gatewayConfig,
    });
    expect((await gateway.service.ingest(makeRun(), ref, sixMiBPng)).status).toBe('ingested');

    const gatewayLimited = makeDeps({
      agent: { id: 'agent-1', provider: 'MyAnthropic', model: 'claude-sonnet-4-5' },
      appConfig: {
        ...gatewayConfig,
        fileConfig: { endpoints: { MyAnthropic: { fileSizeLimit: 4 } } },
      },
    });
    expect(await gatewayLimited.service.ingest(makeRun(), ref, sixMiBPng)).toEqual({
      status: 'skipped',
      skipped: { externalFileId: 'F01', filename: 'big.png', reason: 'too_large' },
    });
  });
});
