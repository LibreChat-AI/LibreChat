import { Readable } from 'node:stream';
import { Constants, EModelEndpoint, EToolResources, Providers } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import {
  resolveUploadEndpoint,
  resolveEffectiveToolResource,
  resolveUploadCodeInterpreterEnabled,
} from './routing';
import { applyTurnDelivery, resolveTurnDeliveryRouting } from '~/agents/files/delivery';
import { encodeAndFormatDocuments } from '~/files/encode/document';
import { encodeAndFormatAudios } from '~/files/encode/audio';
import { createValidPdf } from '~/files/encode/pdf.fixture';
import { UnsupportedProviderAudioError } from './errors';
import { extractFileContext } from '~/files/context';

describe('resolveUploadEndpoint', () => {
  const req = { user: { id: 'user-1' } } as unknown as ServerRequest;

  beforeEach(() => {
    delete (req as unknown as { _uploadAgentCache?: unknown })._uploadAgentCache;
  });

  it('reads the agent so its provider governs an agent upload', async () => {
    const getAgent = jest.fn().mockResolvedValue({ provider: 'Custom Provider' });

    const endpoint = await resolveUploadEndpoint({
      req,
      metadata: { endpoint: EModelEndpoint.agents, agent_id: 'agent_saved01' },
      getAgent,
    });

    expect(endpoint).toBe('Custom Provider');
    expect(getAgent).toHaveBeenCalled();
  });

  it.each(['openAI', 'azureOpenAI', 'MyGateway'])(
    'keeps the provider endpoint carried by an ephemeral conversation (%s)',
    async (endpoint) => {
      const getAgent = jest.fn().mockResolvedValue(null);
      await expect(
        resolveUploadEndpoint({
          req,
          metadata: { endpoint, agent_id: String(Constants.EPHEMERAL_AGENT_ID) },
          getAgent,
        }),
      ).resolves.toBe(endpoint);
    },
  );

  it('leaves an upload naming no agent alone', async () => {
    const getAgent = jest.fn();

    const endpoint = await resolveUploadEndpoint({
      req,
      metadata: { endpoint: EModelEndpoint.openAI },
      getAgent,
    });

    expect(endpoint).toBe(EModelEndpoint.openAI);
    expect(getAgent).not.toHaveBeenCalled();
  });
});

describe('custom endpoint PDF delivery', () => {
  const type = 'application/pdf';
  const endpoint = 'Research';
  const file = { type, filename: 'report.pdf', llmDeliveryPath: 'provider' };
  const agent = { provider: 'openAI', endpoint };

  it.each(['api.deepseek.com', 'api.mistral.ai'])(
    'extracts PDFs for %s on upload and reuses text on later turns',
    async (host) => {
      const req = {
        file: { mimetype: type },
        config: { endpoints: { custom: [{ name: endpoint, baseURL: `https://${host}/v1` }] } },
      } as ServerRequest;
      const getAgent = async () => ({ provider: endpoint });
      for (const metadata of [{ endpoint }, { endpoint: 'agents', agent_id: 'agent_saved01' }]) {
        await expect(resolveEffectiveToolResource({ req, metadata, getAgent })).resolves.toBe(
          EToolResources.context,
        );
      }

      const routing = resolveTurnDeliveryRouting({ agent, config: req.config });
      const context = (attachment: typeof file & { text?: string }) =>
        extractFileContext({
          attachments: applyTurnDelivery([attachment], { routing }),
          tokenCountFn: (text) => text.length,
        });
      await expect(context({ ...file, llmDeliveryPath: 'text', text: 'Plum' })).resolves.toContain(
        'Plum',
      );
      await expect(context(file)).resolves.toContain('upload a searchable copy');
      expect(file.llmDeliveryPath).toBe('provider');
    },
  );

  it('respects explicit PDF delivery and leaves indirect endpoints alone regardless of name', () => {
    const route = (baseURL: string, fileConfig = {}) => {
      const name = 'DeepSeek';
      const routing = resolveTurnDeliveryRouting({
        agent: { provider: name },
        config: { endpoints: { custom: [{ name, baseURL }] }, fileConfig },
      });
      return applyTurnDelivery([file], { routing })[0].llmDeliveryPath;
    };
    expect(
      route('https://api.deepseek.com', {
        defaultLLMDeliveryPath: { overrides: { [type]: 'provider' } },
      }),
    ).toBe('provider');
    expect(
      route('https://api.mistral.ai', {
        endpoints: { DeepSeek: { defaultLLMDeliveryPath: { fallback: 'none' } } },
      }),
    ).toBe('none');
    expect(route('https://proxy.api.mistral.ai/v1')).toBe('provider');
    expect(route('https://api.deepseek.com.proxy.example/v1')).toBe('provider');
    expect(route('https://openrouter.ai/api/v1')).toBe('provider');
    expect(route('http://localhost:8000/v1')).toBe('provider');
  });
});

describe('resolveEffectiveToolResource Responses handling', () => {
  const makeReq = () =>
    ({
      user: { id: 'user-1' },
      file: { mimetype: 'application/pdf' },
      config: { fileConfig: undefined },
    }) as unknown as ServerRequest;

  it('treats the multipart string form of the Responses flag as set', async () => {
    /* Form data has no booleans, so the flag arrives as "true" and a strict comparison
     * would route an Azure PDF to extracted text on a deployment that carries it. */
    const withString = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: 'azureOpenAI', useResponsesApi: 'true' },
      getAgent: jest.fn(),
    });
    const withoutFlag = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: 'azureOpenAI' },
      getAgent: jest.fn(),
    });

    expect(withString).toBeUndefined();
    expect(withoutFlag).toBe('context');
  });

  it('does not classify audio as a context upload when no STT provider is usable', async () => {
    /* Transcription needs exactly one non-empty provider block. A schema holding only
     * allowedAddresses reports STT present while the service refuses it, so calling this
     * a context upload promises a transcript the preflight then waits on. */
    const makeAudioReq = (stt: Record<string, unknown>) =>
      ({
        user: { id: 'user-1' },
        file: { mimetype: 'audio/mpeg' },
        config: { fileConfig: undefined, speech: { stt } },
      }) as unknown as ServerRequest;

    const unusable = await resolveEffectiveToolResource({
      req: makeAudioReq({ allowedAddresses: ['127.0.0.1'] }),
      metadata: { endpoint: EModelEndpoint.openAI },
      getAgent: jest.fn(),
    });
    const usable = await resolveEffectiveToolResource({
      req: makeAudioReq({ openai: { apiKey: 'sk-test' } }),
      metadata: { endpoint: EModelEndpoint.openAI },
      getAgent: jest.fn(),
    });

    expect(unusable).not.toBe('context');
    expect(usable).toBe('context');
  });
});

describe('files sent directly to Bedrock', () => {
  const upload = (
    mimetype: string,
    metadata: Record<string, string> = {},
    legacyFileUploadUX = true,
  ) =>
    resolveEffectiveToolResource({
      req: Object.assign({} as ServerRequest, {
        file: { mimetype, originalname: 'upload' },
        config: {
          fileConfig: {
            endpoints: { default: { legacyFileUploadUX, supportedMimeTypes: ['.*'] } },
          },
        },
      }),
      metadata: { endpoint: EModelEndpoint.bedrock, ...metadata },
      getAgent: jest.fn().mockResolvedValue({ provider: EModelEndpoint.bedrock }),
    });

  it.each(['application/zip', 'audio/mpeg', 'video/mp4'])(
    'refuses %s, which Bedrock is never sent',
    async (mimetype) => {
      await expect(upload(mimetype)).rejects.toMatchObject({
        message: 'com_error_files_provider_type',
        userErrorStatusCode: 415,
      });
    },
  );

  it.each([
    'application/pdf',
    'text/plain',
    'text/csv',
    'text/markdown',
    'image/png',
    'application/json',
    'text/x-python',
  ])('takes %s', async (mimetype) => {
    await expect(upload(mimetype)).resolves.toBeUndefined();
  });

  it('goes by the same types for a saved agent that runs on Bedrock', async () => {
    const saved = { endpoint: EModelEndpoint.agents, agent_id: 'agent_saved01' };
    await expect(upload('application/json', saved)).resolves.toBeUndefined();
    await expect(upload('application/zip', saved)).rejects.toMatchObject({
      message: 'com_error_files_provider_type',
    });
  });

  it.each([EToolResources.context, EToolResources.execute_code, EToolResources.file_search])(
    'takes JSON for %s',
    async (tool_resource) => {
      await expect(upload('application/json', { tool_resource })).resolves.toBe(tool_resource);
    },
  );

  it('takes JSON for a provider that is sent it', async () => {
    await expect(
      upload('application/json', { endpoint: EModelEndpoint.openAI }),
    ).resolves.toBeUndefined();
  });

  it('takes JSON as text where no destination was chosen', async () => {
    await expect(upload('application/json', {}, false)).resolves.toBe(EToolResources.context);
  });

  it.each([
    'application/pdf',
    'application/msword',
    'text/csv',
    'application/json',
    'application/json; charset=utf-8',
    'Application/JSON',
    'text/x-python; charset=utf-8',
    'application/x-sh',
    'application/zip',
    'application/octet-stream',
    'audio/mpeg',
  ])('takes %s only if the model is then sent it', async (type) => {
    const content = type === 'application/pdf' ? createValidPdf(1) : Buffer.from('abc');
    const file = { file_id: 'file-1', filename: 'upload', filepath: '/uploads/upload' };
    const { documents } = await encodeAndFormatDocuments(
      Object.assign({} as ServerRequest, { config: {} }),
      [Object.assign({} as IMongoFile, file, { source: 'local', type, bytes: content.length })],
      { provider: Providers.BEDROCK, model: 'anthropic.claude-sonnet-4-20250514-v1:0' },
      () => ({ getDownloadStream: async () => Readable.from([content]) }),
    );
    const taken = upload(type).then(
      () => true,
      () => false,
    );
    expect(await taken).toBe(documents.length === 1);
  });
});

describe('direct provider audio preflight', () => {
  const makeReq = (legacyFileUploadUX = false, mimetype = 'audio/wma', originalname = 'clip.wma') =>
    Object.assign({} as ServerRequest, {
      file: {
        mimetype,
        originalname,
        fieldname: 'file',
        encoding: '7bit',
        size: 16,
        destination: '/uploads',
        filename: originalname,
        path: '/uploads/audio-1',
        stream: Readable.from(Buffer.alloc(16)),
        buffer: Buffer.alloc(16),
      },
      config: {
        fileConfig: {
          endpoints: { MyGateway: { supportedMimeTypes: ['audio/.*'], legacyFileUploadUX } },
        },
      },
    });

  it.each([false, true])(
    'rejects unsupported audio before processing (legacy=%s)',
    async (legacy) => {
      await expect(
        resolveEffectiveToolResource({
          req: makeReq(legacy),
          metadata: { endpoint: 'MyGateway' },
          getAgent: jest.fn(),
        }),
      ).rejects.toMatchObject({
        message: 'com_error_files_provider_audio_format',
        userErrorStatusCode: 415,
      });
    },
  );

  it('uses the resolved agent endpoint and reuses the agent read', async () => {
    const req = makeReq();
    const getAgent = jest.fn().mockResolvedValue({ provider: 'MyGateway' });
    const metadata = { endpoint: EModelEndpoint.agents, agent_id: 'agent_saved01' };
    await resolveUploadEndpoint({ req, metadata, getAgent });
    await expect(resolveEffectiveToolResource({ req, metadata, getAgent })).rejects.toBeInstanceOf(
      UnsupportedProviderAudioError,
    );
    expect(getAgent).toHaveBeenCalledTimes(1);
  });

  it.each([EToolResources.context, EToolResources.ocr, EToolResources.execute_code])(
    'preserves explicit %s uploads',
    async (tool_resource) => {
      await expect(
        resolveEffectiveToolResource({
          req: makeReq(true),
          metadata: { endpoint: 'MyGateway', tool_resource },
          getAgent: jest.fn(),
        }),
      ).resolves.toBe(
        tool_resource === EToolResources.ocr ? EToolResources.context : tool_resource,
      );
    },
  );

  it('preserves audio explicitly routed to transcription', async () => {
    const req = makeReq();
    req.config!.fileConfig!.defaultLLMDeliveryPath = { overrides: { 'audio/*': 'text' } };
    await expect(
      resolveEffectiveToolResource({
        req,
        metadata: { endpoint: 'MyGateway' },
        getAgent: jest.fn(),
      }),
    ).resolves.toBe(EToolResources.context);
  });

  it.each([EModelEndpoint.google, Providers.VERTEXAI])(
    'does not apply input_audio rules to %s',
    async (endpoint) => {
      await expect(
        resolveEffectiveToolResource({
          req: makeReq(),
          metadata: { endpoint },
          getAgent: jest.fn(),
        }),
      ).resolves.toBeUndefined();
    },
  );

  it('also rejects unsupported OpenRouter audio', async () => {
    await expect(
      resolveEffectiveToolResource({
        req: makeReq(),
        metadata: { endpoint: Providers.OPENROUTER },
        getAgent: jest.fn(),
      }),
    ).rejects.toBeInstanceOf(UnsupportedProviderAudioError);
  });

  it.each([
    ['audio/wave', 'clip.wave', 'wav'],
    ['audio/mpeg', 'recording', 'mp3'],
    ['audio/unknown', 'clip.pcm16', 'pcm16'],
  ])(
    'delivers an accepted %s upload through the real encoder',
    async (mimetype, originalname, format) => {
      const req = makeReq(false, mimetype, originalname);
      await expect(
        resolveEffectiveToolResource({
          req,
          metadata: { endpoint: 'MyGateway' },
          getAgent: jest.fn(),
        }),
      ).resolves.toBeUndefined();
      const file = {
        file_id: 'audio-1',
        filename: originalname,
        filepath: '/uploads/audio-1',
        type: mimetype,
        bytes: 16,
        source: 'local',
      } as IMongoFile;
      const result = await encodeAndFormatAudios(
        req,
        [file],
        { provider: Providers.OPENAI, endpoint: 'MyGateway' },
        () => ({ getDownloadStream: async () => Readable.from(Buffer.alloc(16)) }),
      );
      expect(result.audios).toEqual([
        {
          type: 'input_audio',
          input_audio: { data: Buffer.alloc(16).toString('base64'), format },
        },
      ]);
    },
  );
});

describe('spreadsheet Code Interpreter upload routing', () => {
  const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const makeReq = (mimetype = xlsxMime, body?: Record<string, unknown>) =>
    ({
      user: { id: 'user-1' },
      file: { mimetype, originalname: 'sales.xlsx' },
      body: body ?? {},
      config: { fileConfig: undefined },
    }) as unknown as ServerRequest;

  it('routes a spreadsheet off text context for a saved agent with execute_code when authorized', async () => {
    const getAgent = jest.fn().mockResolvedValue({
      provider: EModelEndpoint.openAI,
      tools: [EToolResources.execute_code],
    });
    const allowed = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: EModelEndpoint.agents, agent_id: 'agent_code' },
      getAgent,
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });
    const capDisabled = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: EModelEndpoint.agents, agent_id: 'agent_code' },
      getAgent,
      checkCodeCapability: jest.fn().mockResolvedValue(false),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });
    const roleDenied = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: EModelEndpoint.agents, agent_id: 'agent_code' },
      getAgent,
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(false),
    });

    expect(allowed).toBeUndefined();
    expect(capDisabled).toBe(EToolResources.context);
    expect(roleDenied).toBe(EToolResources.context);
  });

  it('ignores client execute_code flag on a saved agent that lacks execute_code', async () => {
    const getAgent = jest.fn().mockResolvedValue({
      provider: EModelEndpoint.openAI,
      tools: [],
    });
    const resource = await resolveEffectiveToolResource({
      req: makeReq(xlsxMime, { execute_code: 'true' }),
      metadata: { endpoint: EModelEndpoint.agents, agent_id: 'agent_plain', execute_code: 'true' },
      getAgent,
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });

    expect(resource).toBe(EToolResources.context);
  });

  it('routes an ephemeral spreadsheet upload off text context only when execute_code is enabled and authorized', async () => {
    const enabled = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: EModelEndpoint.openAI, execute_code: 'true' },
      getAgent: jest.fn(),
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });
    const off = await resolveEffectiveToolResource({
      req: makeReq(),
      metadata: { endpoint: EModelEndpoint.openAI },
      getAgent: jest.fn(),
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });
    const viaRoleLookup = await resolveEffectiveToolResource({
      req: { ...makeReq(), user: { id: 'user-1', role: 'USER' } } as unknown as ServerRequest,
      metadata: { endpoint: EModelEndpoint.openAI, execute_code: 'true' },
      getAgent: jest.fn(),
      checkCapability: jest.fn().mockResolvedValue(true),
      getRoleByName: jest.fn().mockResolvedValue({
        permissions: { RUN_CODE: { USE: true } },
      }),
    });
    const nonSpreadsheet = await resolveUploadCodeInterpreterEnabled({
      req: makeReq('text/plain'),
      metadata: { execute_code: 'true' },
      mimeType: 'text/plain',
      checkCodeCapability: jest.fn().mockResolvedValue(true),
      getRunCodeGrant: jest.fn().mockResolvedValue(true),
    });

    expect(enabled).toBeUndefined();
    expect(off).toBe(EToolResources.context);
    expect(viaRoleLookup).toBeUndefined();
    expect(nonSpreadsheet).toBe(false);
  });
});
