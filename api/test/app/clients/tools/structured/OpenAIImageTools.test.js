const axios = require('axios');
const OpenAI = require('openai');
const FormData = require('form-data');
const { Readable } = require('stream');
const { createServer } = require('http');
const createOpenAIImageTools = require('~/app/clients/tools/structured/OpenAIImageTools');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');

const VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const VALID_WEBP_B64 = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=';
const VALID_JPEG_B64 =
  '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z';

jest.mock('axios');
jest.mock('openai');
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  redactMessage: (message) => message,
}));

jest.mock('@librechat/api', () => ({
  formatToolError: jest.requireActual('@librechat/api').formatToolError,
  usesOwnImageKey: jest.requireActual('@librechat/api').usesOwnImageKey,
  runImageOrder: jest.requireActual('@librechat/api').runImageOrder,
  sendImageGeneration: jest.requireActual('@librechat/api').sendImageGeneration,
  assertImagePrompt: jest.requireActual('@librechat/api').assertImagePrompt,
  resolveDownloadPath: jest.requireActual('@librechat/api').resolveDownloadPath,
  logAxiosError: jest.fn(),
  oaiToolkit: {
    image_gen_oai: {
      name: 'image_gen_oai',
      description: 'Generate an image',
      schema: {},
    },
    image_edit_oai: {
      name: 'image_edit_oai',
      description: 'Edit an image',
      schema: {},
    },
  },
  extractBaseURL: jest.fn((url) => url),
  applyAxiosProxyConfig: jest.fn(),
  getOutboundDispatcher: jest.requireActual('@librechat/api').getOutboundDispatcher,
  configuredRequestBudget: jest.requireActual('@librechat/api').configuredRequestBudget,
  getImageGenClientOptions: jest.requireActual('@librechat/api').getImageGenClientOptions,
  resolveImageEdit: jest.requireActual('@librechat/api').resolveImageEdit,
  resolveImageOutputFormat: jest.requireActual('@librechat/api').resolveImageOutputFormat,
  appendImageEditOptions: jest.requireActual('@librechat/api').appendImageEditOptions,
  guardAreaEdit: jest.requireActual('@librechat/api').guardAreaEdit,
  appendAreaParts: jest.requireActual('@librechat/api').appendAreaParts,
}));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));

jest.mock('~/models', () => ({
  getFiles: jest.fn().mockResolvedValue([]),
}));

describe('OpenAIImageTools - IMAGE_GEN_OAI_MODEL environment variable', () => {
  let originalEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };

    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    delete process.env.IMAGE_GEN_OAI_MODEL;
    delete process.env.IMAGE_GEN_OAI_BASEURL;
    delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;

    axios.post.mockResolvedValue({
      data: { data: [{ b64_json: VALID_PNG_B64 }] },
    });
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('image-data')])),
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: jest.fn().mockResolvedValue({
          data: [
            {
              b64_json: VALID_PNG_B64,
            },
          ],
        }),
      },
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
  });

  const createTools = () =>
    createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
      imageFiles: [
        {
          file_id: 'source-image',
          source: 'local',
          filepath: 'source-image.png',
          filename: 'source-image.png',
          type: 'image/png',
        },
      ],
    });

  it.each([undefined, ''])('defaults generation when IMAGE_GEN_OAI_MODEL=%j', async (model) => {
    if (model !== undefined) {
      process.env.IMAGE_GEN_OAI_MODEL = model;
    }

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: VALID_PNG_B64,
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-image-2.5-flare',
      }),
      expect.any(Object),
    );
  });

  it.each([
    'gpt-image-1',
    'gpt-image-1.5',
    'gpt-image-2',
    'gpt-image-2.5-flare',
    'gpt-image-2.5-sunburst',
    'gpt-image-2.6-sunburst',
    'gpt-image-2.6-flare',
    ' ',
  ])('should preserve the configured generation model %j', async (model) => {
    process.env.IMAGE_GEN_OAI_MODEL = model;

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: VALID_PNG_B64,
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model,
      }),
      expect.any(Object),
    );
  });

  it('should use custom model name from IMAGE_GEN_OAI_MODEL environment variable', async () => {
    process.env.IMAGE_GEN_OAI_MODEL = 'custom-image-model';

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [
        {
          b64_json: VALID_PNG_B64,
        },
      ],
    });

    OpenAI.mockImplementation(() => ({
      images: {
        generate: mockGenerate,
      },
    }));

    const [imageGenTool] = createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
    });

    await imageGenTool.func({ prompt: 'test prompt' });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'custom-image-model',
      }),
      expect.any(Object),
    );
  });

  it.each([
    [undefined, 'gpt-image-2.5-flare'],
    ['', 'gpt-image-2.5-flare'],
    ['gpt-image-1', 'gpt-image-1'],
    ['gpt-image-1.5', 'gpt-image-1.5'],
    ['gpt-image-2', 'gpt-image-2'],
    ['gpt-image-2.5-flare', 'gpt-image-2.5-flare'],
    ['gpt-image-2.5-sunburst', 'gpt-image-2.5-sunburst'],
    ['gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst'],
    ['gpt-image-2.6-flare', 'gpt-image-2.6-flare'],
    ['custom-image-model', 'custom-image-model'],
    [' ', ' '],
  ])('preserves the editing model for IMAGE_GEN_OAI_MODEL=%j', async (model, expectedModel) => {
    if (model !== undefined) {
      process.env.IMAGE_GEN_OAI_MODEL = model;
    }
    const append = jest.spyOn(FormData.prototype, 'append');
    const [, imageEditTool] = createTools();

    await imageEditTool.func({ prompt: 'test prompt', image_ids: ['source-image'] });

    expect(append).toHaveBeenCalledWith('model', expectedModel);
    expect(axios.post).toHaveBeenCalledWith(
      '/images/edits',
      expect.any(FormData),
      expect.any(Object),
    );
  });

  describe.each([
    [undefined, 'gpt-image-2.5-flare'],
    ['', 'gpt-image-2.5-flare'],
    ['gpt-image-2.5-flare', 'gpt-image-2.5-flare'],
    ['gpt-image-2.5-flare-2026-09-08', 'gpt-image-2.5-flare-2026-09-08'],
    ['gpt-image-2.5-sunburst', 'gpt-image-2.5-sunburst'],
    ['gpt-image-2.5-sunburst-2026-09-08', 'gpt-image-2.5-sunburst-2026-09-08'],
    ['gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst'],
    ['gpt-image-2.6-flare', 'gpt-image-2.6-flare'],
  ])('quality forwarding for IMAGE_GEN_OAI_MODEL=%j', (model, expectedModel) => {
    it.each(['low', 'medium', 'high', 'xhigh', 'max'])(
      'passes quality %s to generations and edits',
      async (quality) => {
        if (model !== undefined) {
          process.env.IMAGE_GEN_OAI_MODEL = model;
        }
        const generate = jest.fn().mockResolvedValue({
          data: [{ b64_json: VALID_PNG_B64 }],
        });
        OpenAI.mockImplementation(() => ({ images: { generate } }));
        const append = jest.spyOn(FormData.prototype, 'append');
        const [imageGenTool, imageEditTool] = createTools();

        const [, generation] = await imageGenTool.func({ prompt: 'test prompt', quality });
        const [, edit] = await imageEditTool.func({
          prompt: 'test prompt',
          image_ids: ['source-image'],
          quality,
        });

        expect(generate).toHaveBeenCalledWith(
          expect.objectContaining({ model: expectedModel, quality, size: 'auto' }),
          expect.any(Object),
        );
        expect(append).toHaveBeenCalledWith('model', expectedModel);
        expect(append).toHaveBeenCalledWith('quality', quality);
        expect(axios.post).toHaveBeenCalledWith(
          '/images/edits',
          expect.any(FormData),
          expect.any(Object),
        );
        for (const artifact of [generation, edit]) {
          expect(artifact.content[0].image_url.url).toBe(`data:image/png;base64,${VALID_PNG_B64}`);
          expect(artifact.file_ids).toHaveLength(1);
        }
      },
    );
  });

  it('should preserve the configured Azure deployment for generation and editing', async () => {
    const model = 'azure-image-deployment';
    const baseURL = 'https://azure.test/openai/deployments/azure-image-deployment';
    const apiVersion = '2025-04-01-preview';
    process.env.IMAGE_GEN_OAI_MODEL = model;
    process.env.IMAGE_GEN_OAI_BASEURL = baseURL;
    process.env.IMAGE_GEN_OAI_AZURE_API_VERSION = apiVersion;

    const mockGenerate = jest.fn().mockResolvedValue({
      data: [{ b64_json: VALID_PNG_B64 }],
    });
    OpenAI.mockImplementation(() => ({ images: { generate: mockGenerate } }));
    const append = jest.spyOn(FormData.prototype, 'append');
    const [imageGenTool, imageEditTool] = createTools();

    await imageGenTool.func({ prompt: 'test prompt' });
    await imageEditTool.func({ prompt: 'test prompt', image_ids: ['source-image'] });

    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ model }),
      expect.any(Object),
    );
    expect(OpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL,
        defaultQuery: { 'api-version': apiVersion },
      }),
    );
    expect(append).toHaveBeenCalledWith('model', model);
    expect(axios.post).toHaveBeenCalledWith(
      '/images/edits',
      expect.any(FormData),
      expect.objectContaining({
        baseURL,
        params: { 'api-version': apiVersion },
        headers: expect.objectContaining({ 'api-key': 'test-api-key' }),
      }),
    );
  });
});

describe('OpenAIImageTools - approved error text', () => {
  const { logger } = require('@librechat/data-schemas');
  const { logAxiosError } = require('@librechat/api');
  const SECRET = 'PRIVATE-PROVIDER-DETAIL';
  const FALLBACK = 'Error: The tool request failed.';
  let originalEnv;

  const providerError = (status) =>
    Object.assign(new Error(`${status} ${SECRET}`), {
      status,
      response: { status, data: { error: { message: SECRET } } },
    });

  const createTools = () =>
    createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
      imageFiles: [
        {
          file_id: 'source-image',
          source: 'local',
          filepath: 'source-image.png',
          filename: 'source-image.png',
          type: 'image/png',
        },
      ],
    });

  const failGeneration = (error) =>
    OpenAI.mockImplementation(() => ({
      images: { generate: jest.fn().mockRejectedValue(error) },
    }));

  /** True when any logged argument, including an error message, carries the text. */
  const logged = (text) =>
    [logger.warn, logger.error, logger.debug, logAxiosError]
      .flatMap((method) => method.mock.calls.flat())
      .some((arg) => `${arg instanceof Error ? arg.message : JSON.stringify(arg)}`.includes(text));

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    delete process.env.IMAGE_GEN_OAI_BASEURL;
    delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('image-data')])),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('words a failing generation from its status, never the provider message', async () => {
    failGeneration(providerError(400));
    const [imageGenTool] = createTools();

    const [text] = await imageGenTool.func({ prompt: 'test prompt' });

    expect(text).toBe(
      'Error: OpenAI image generation rejected the request parameters; check them and try again (status 400).',
    );
    expect(logger.warn).toHaveBeenCalledWith('[OpenAI image generation] Tool request failed', {
      status: 400,
    });
    expect(logged(SECRET)).toBe(false);
  });

  it('returns the stable fallback for a generation failure without a status', async () => {
    failGeneration(new Error(`connect ECONNREFUSED ${SECRET}`));
    const [imageGenTool] = createTools();

    const [text] = await imageGenTool.func({ prompt: 'test prompt' });

    expect(text).toBe(FALLBACK);
    expect(logged(SECRET)).toBe(false);
  });

  it.each([{ image_ids: ['missing'] }, { image_ids: ['source-image', 'missing'] }])(
    'rejects edits with unresolved IDs before upload ($image_ids)',
    async ({ image_ids }) => {
      const [, edit] = createTools();

      await expect(edit.func({ prompt: 'combine', image_ids })).rejects.toMatchObject({
        name: 'ToolInputError',
        message: expect.stringMatching(/missing.*source-image/),
      });
      expect(axios.post).not.toHaveBeenCalled();
    },
  );

  it('words a failing edit from its status, never the provider message', async () => {
    axios.post.mockRejectedValue(providerError(401));
    const [, imageEditTool] = createTools();

    const [text] = await imageEditTool.func({ prompt: 'test prompt', image_ids: ['source-image'] });

    expect(text).toBe(
      'Error: OpenAI image editing rejected the configured credentials (status 401).',
    );
    expect(logged(SECRET)).toBe(false);
  });

  it('returns the stable fallback for an edit failure without a status', async () => {
    axios.post.mockRejectedValue(new Error(`socket hang up ${SECRET}`));
    const [, imageEditTool] = createTools();

    const [text] = await imageEditTool.func({ prompt: 'test prompt', image_ids: ['source-image'] });

    expect(text).toBe(FALLBACK);
    expect(logged(SECRET)).toBe(false);
  });
});

describe('OpenAIImageTools - empty image responses', () => {
  const EMPTY =
    'Error: No image was returned by the image API. The provider may have declined this prompt, so ask the user to rephrase it; if this keeps happening, check the image API configuration.';
  let originalEnv;

  const createTools = () =>
    createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' } },
      imageFiles: [
        {
          file_id: 'source-image',
          source: 'local',
          filepath: 'source-image.png',
          filename: 'source-image.png',
          type: 'image/png',
        },
      ],
    });

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    delete process.env.IMAGE_GEN_OAI_BASEURL;
    delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('image-data')])),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it.each([
    ['an empty data array', { created: 1791504080, data: [], usage: { total_tokens: 1128 } }],
    ['no data field', { created: 1791504080 }],
    ['an entry without an image', { data: [{}] }],
  ])('returns guidance instead of throwing when generation gets %s', async (_label, body) => {
    OpenAI.mockImplementation(() => ({
      images: { generate: jest.fn().mockResolvedValue(body) },
    }));
    const [imageGenTool] = createTools();

    const [text, artifact] = await imageGenTool.func({ prompt: 'A plain red circle' });

    expect(text).toBe(EMPTY);
    expect(artifact).toEqual({});
  });

  it.each([
    ['an empty data array', { data: [] }],
    ['an entry without an image', { data: [{}] }],
  ])('returns the same guidance when editing gets %s', async (_label, body) => {
    axios.post.mockResolvedValue({ data: body });
    const [, imageEditTool] = createTools();

    const [text, artifact] = await imageEditTool.func({
      prompt: 'Make it blue',
      image_ids: ['source-image'],
    });

    expect(text).toBe(EMPTY);
    expect(artifact).toEqual({});
  });
});

describe('OpenAIImageTools - client timeout', () => {
  let originalEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };

    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';

    OpenAI.mockImplementation(() => ({
      images: {
        generate: jest.fn().mockResolvedValue({
          data: [{ b64_json: VALID_PNG_B64 }],
        }),
      },
    }));
    axios.post.mockResolvedValue({
      data: { data: [{ b64_json: VALID_PNG_B64 }] },
    });
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('image-data')])),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const createTools = (config) =>
    createOpenAIImageTools({
      isAgent: true,
      override: false,
      req: { user: { id: 'test-user' }, config },
      imageFiles: [
        {
          file_id: 'source-image',
          source: 'local',
          filepath: 'source-image.png',
          filename: 'source-image.png',
          type: 'image/png',
        },
      ],
    });

  const generate = async (config) => {
    const [imageGenTool] = createTools(config);
    await imageGenTool.func({ prompt: 'test prompt' });
    return OpenAI.mock.calls[0][0];
  };

  const edit = async (config, runnableConfig) => {
    const [, imageEditTool] = createTools(config);
    await imageEditTool.func(
      { prompt: 'test prompt', image_ids: ['source-image'] },
      undefined,
      runnableConfig,
    );
    return axios.post.mock.calls[0][2];
  };

  it('should pass timeouts.imageGenerationMs to the OpenAI client', async () => {
    const clientConfig = await generate({ timeouts: { imageGenerationMs: 1800000 } });

    expect(clientConfig).toMatchObject({
      timeout: 1800000,
      fetchOptions: { dispatcher: expect.anything() },
    });
  });

  it('should use the default budget for generation when unset', async () => {
    const clientConfig = await generate(undefined);

    expect(clientConfig.timeout).toBe(300000);
  });

  it('should pass timeouts.imageGenerationMs to image_edit_oai requests', async () => {
    const axiosConfig = await edit({ timeouts: { imageGenerationMs: 1800000 } });

    expect(axiosConfig).toMatchObject({
      timeout: 1800000,
      timeoutErrorMessage: expect.stringContaining('timeouts.imageGenerationMs (1800000 ms)'),
      signal: expect.any(AbortSignal),
    });
    expect(axiosConfig.signal.aborted).toBe(false);
  });

  it('should use the default budget for image_edit_oai when unset', async () => {
    const axiosConfig = await edit(undefined);

    expect(axiosConfig).toMatchObject({
      timeout: 300000,
      signal: expect.any(AbortSignal),
    });
  });

  it('should propagate caller cancellation to the image_edit_oai budget signal', async () => {
    const controller = new AbortController();
    const axiosConfig = await edit(
      { timeouts: { imageGenerationMs: 1800000 } },
      { signal: controller.signal },
    );

    expect(axiosConfig.signal.aborted).toBe(false);
    controller.abort();
    expect(axiosConfig.signal.aborted).toBe(true);
  });
});

describe('OpenAIImageTools - image editing output options', () => {
  const { logger } = require('@librechat/data-schemas');
  let originalEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };

    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    delete process.env.IMAGE_GEN_OAI_BASEURL;
    delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;

    axios.post.mockResolvedValue({
      data: {
        data: [
          {
            b64_json: VALID_PNG_B64,
          },
        ],
      },
    });
    OpenAI.mockImplementation(() => ({
      images: {
        generate: jest.fn().mockResolvedValue({
          data: [
            {
              b64_json: VALID_PNG_B64,
            },
          ],
        }),
      },
    }));
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('image'))),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
  });

  const buildTools = (imageOutputType) =>
    createOpenAIImageTools({
      isAgent: true,
      req: { user: { id: 'test-user' } },
      imageOutputType,
      imageFiles: [
        {
          file_id: 'image-1',
          filepath: '/tmp/image.png',
          filename: 'image.png',
          type: 'image/png',
          source: 'local',
        },
      ],
    });

  it('sends transparent background options and returns the resolved output MIME type', async () => {
    const append = jest.spyOn(FormData.prototype, 'append');
    const [, imageEditTool] = buildTools('jpeg');

    const result = await imageEditTool.func({
      prompt: 'remove the background',
      image_ids: ['image-1'],
      background: 'transparent',
    });

    expect(append).toHaveBeenCalledWith('background', 'transparent');
    expect(append).toHaveBeenCalledWith('output_format', 'png');
    expect(append).toHaveBeenCalledWith('quality', 'auto');
    expect(append).toHaveBeenCalledWith('size', 'auto');
    expect(logger.warn).toHaveBeenCalledWith(
      '[ImageEditOAI] Transparent background requires PNG or WebP format, defaulting to PNG',
    );
    expect(result[1].content[0].image_url.url).toBe(`data:image/png;base64,${VALID_PNG_B64}`);
  });

  it('preserves webp output format for transparent background edits', async () => {
    axios.post.mockResolvedValue({ data: { data: [{ b64_json: VALID_WEBP_B64 }] } });
    const append = jest.spyOn(FormData.prototype, 'append');
    const [, imageEditTool] = buildTools('webp');

    const result = await imageEditTool.func({
      prompt: 'remove the background',
      image_ids: ['image-1'],
      background: 'transparent',
    });

    expect(append).toHaveBeenCalledWith('background', 'transparent');
    expect(append).toHaveBeenCalledWith('output_format', 'webp');
    expect(result[1].content[0].image_url.url).toBe(`data:image/webp;base64,${VALID_WEBP_B64}`);
  });

  it('forwards opaque background and configured jpeg format on edits', async () => {
    axios.post.mockResolvedValue({ data: { data: [{ b64_json: VALID_JPEG_B64 }] } });
    const append = jest.spyOn(FormData.prototype, 'append');
    const [, imageEditTool] = buildTools('jpeg');

    const result = await imageEditTool.func({
      prompt: 'make the background solid white',
      image_ids: ['image-1'],
      background: 'opaque',
    });

    expect(append).toHaveBeenCalledWith('background', 'opaque');
    expect(append).toHaveBeenCalledWith('output_format', 'jpeg');
    expect(result[1].content[0].image_url.url).toBe(`data:image/jpeg;base64,${VALID_JPEG_B64}`);
  });

  it('sends the configured output format and omits background when background is omitted', async () => {
    axios.post.mockResolvedValue({ data: { data: [{ b64_json: VALID_WEBP_B64 }] } });
    const append = jest.spyOn(FormData.prototype, 'append');
    const [, imageEditTool] = buildTools('webp');

    const result = await imageEditTool.func({
      prompt: 'adjust the lighting',
      image_ids: ['image-1'],
    });

    expect(append).not.toHaveBeenCalledWith('background', expect.anything());
    expect(append).toHaveBeenCalledWith('output_format', 'webp');
    expect(result[1].content[0].image_url.url).toBe(`data:image/webp;base64,${VALID_WEBP_B64}`);
  });

  it('falls back to PNG and logs a warning for transparent image generation with jpeg configured', async () => {
    const generate = jest.fn().mockResolvedValue({
      data: [{ b64_json: VALID_PNG_B64 }],
    });
    OpenAI.mockImplementation(() => ({ images: { generate } }));
    const [imageGenTool] = buildTools('jpeg');

    const result = await imageGenTool.func({
      prompt: 'a transparent sticker',
      background: 'transparent',
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[ImageGenOAI] Transparent background requires PNG or WebP format, defaulting to PNG',
    );
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        background: 'transparent',
        output_format: 'png',
        output_compression: undefined,
      }),
      expect.any(Object),
    );
    expect(result[1].content[0].image_url.url).toBe(`data:image/png;base64,${VALID_PNG_B64}`);
  });
});

describe('OpenAIImageTools - images returned as a URL', () => {
  const png = Buffer.from(VALID_PNG_B64, 'base64');
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  const { createRemoteFileDownloader } = jest.requireActual('@librechat/api');

  let server;
  let imageUrl;
  let originalEnv;

  beforeAll(async () => {
    server = createServer((_req, res) => res.end(png));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    const origin = `http://127.0.0.1:${server.address().port}`;
    imageUrl = `${origin}/generated/image.png`;
    process.env.IMAGE_GEN_OAI_BASEURL = `${origin}/v1`;
    delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;

    OpenAI.mockImplementation(() => ({
      images: { generate: jest.fn().mockResolvedValue({ data: [{ url: imageUrl }] }) },
    }));
    axios.post.mockResolvedValue({ data: { data: [{ url: imageUrl }] } });
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([png])),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const buildTools = () =>
    createOpenAIImageTools({
      isAgent: true,
      override: false,
      IMAGE_GEN_OAI_API_KEY: 'test-api-key',
      readRemoteFileBuffer: createRemoteFileDownloader().readRemoteFileBuffer,
      req: { user: { id: 'test-user' } },
      imageFiles: [{ file_id: 'image-1', source: 'local', filepath: '/tmp/a.png', filename: 'a' }],
    });

  it('shows a generated image downloaded from the URL', async () => {
    const [imageGenTool] = buildTools();

    const result = await imageGenTool.func({ prompt: 'a lighthouse' });

    expect(result[1].content[0].image_url.url).toBe(dataUrl);
  });

  it('shows an edited image downloaded from the URL', async () => {
    const [, imageEditTool] = buildTools();

    const result = await imageEditTool.func({ prompt: 'add fog', image_ids: ['image-1'] });

    expect(result[1].content[0].image_url.url).toBe(dataUrl);
  });
});

describe('image_edit_oai with a selected area', () => {
  const { getFiles } = require('~/models');
  const { restoreImageArea, getEditSource } = jest.requireActual('@librechat/api');
  const sharp = require('sharp');

  it('sends the source first with a mask and records what was edited', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
    const getDownloadStream = jest.fn(async () => Readable.from([png]));
    getStrategyFunctions.mockReturnValue({ getDownloadStream });
    axios.post.mockResolvedValue({ data: { data: [{ b64_json: VALID_PNG_B64 }] } });
    const append = jest.spyOn(FormData.prototype, 'append');
    const agent = Promise.resolve({ tools: ['image_gen_oai'] });
    const req = { user: { id: 'test-user' }, body: { endpointOption: { agent } } };
    const image = (file_id) => ({
      file_id,
      source: 'local',
      filepath: `${file_id}.png`,
      storageKey: `keys/${file_id}.png`,
      filename: `${file_id}.png`,
      type: 'image/png',
    });
    await restoreImageArea(
      req,
      { file_id: 'source', shapes: [{ type: 'rect', x: 0, y: 0, width: 1, height: 0.5 }] },
      async () => [{ file_id: 'source', type: 'image/png', width: 8, height: 8 }],
    );
    getFiles.mockResolvedValueOnce([image('source')]);
    const [, editTool] = createOpenAIImageTools({
      isAgent: true,
      req,
      imageFiles: [image('logo'), image('source')],
    });

    /* The mocked toolkit above declares no response format; the real one returns an artifact. */
    editTool.responseFormat = 'content_and_artifact';
    const message = await editTool.invoke({
      id: 'call_1',
      name: 'image_edit_oai',
      type: 'tool_call',
      args: { prompt: 'add it', image_ids: ['logo', 'source'] },
    });

    const parts = append.mock.calls.filter(([name]) => name === 'image[]' || name === 'mask');
    expect(parts.map(([name, , options]) => `${name}:${options.filename}`)).toEqual([
      'image[]:image.png',
      'mask:mask.png',
      'image[]:logo.png',
    ]);
    expect(getEditSource(message.artifact)).toEqual({ file_id: 'source' });
    /* A record with an object key is read by it, not by its URL. */
    expect(getDownloadStream).toHaveBeenCalledWith(req, 'keys/source.png');
  });

  it('refuses image_gen_oai during an area turn before sending and stops on a second wrong call', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    const generate = jest.fn();
    OpenAI.mockImplementation(() => ({ images: { generate } }));
    const agent = Promise.resolve({ tools: ['image_gen_oai'] });
    const req = { user: { id: 'test-user' }, body: { endpointOption: { agent } } };
    await restoreImageArea(
      req,
      { file_id: 'source', shapes: [{ type: 'rect', x: 0, y: 0, width: 1, height: 0.5 }] },
      async () => [{ file_id: 'source', type: 'image/png', width: 8, height: 8 }],
    );
    const [genTool, editTool] = createOpenAIImageTools({ isAgent: true, req });

    const [firstText] = await genTool.func({ prompt: 'a new scene' });
    const [secondText] = await editTool.func({ prompt: 'wrong file', image_ids: ['other'] });

    expect(firstText).toMatch(/image_edit_oai.*"source"/);
    expect(secondText).toMatch(/could not be edited/);
    expect(generate).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted record', null, 'image_edit_source_not_found'],
    ['database', null, 'image_edit_check_failed'],
    ['s3', { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }, 'image_edit_check_failed'],
    ['local', { code: 'ENOENT' }, 'image_edit_source_not_found'],
    ['s3', { name: 'NoSuchKey' }, 'image_edit_source_not_found'],
    ['cloudfront', { status: 404 }, 'image_edit_source_not_found'],
    ['cloudfront', { name: 'NoSuchKey' }, 'image_edit_source_not_found'],
    ['azure_blob', { code: 'BlobNotFound', statusCode: 404 }, 'image_edit_source_not_found'],
    ['firebase', { response: { status: 404 } }, 'image_edit_source_not_found'],
    ['s3', { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }, 'image_edit_check_failed'],
    ['azure_blob', { code: 'ContainerNotFound', statusCode: 404 }, 'image_edit_check_failed'],
    ['firebase', { response: { status: 503 } }, 'image_edit_check_failed'],
  ])('reports a source failure on %s (%j)', async (source, failure, code) => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    const agent = Promise.resolve({ tools: ['image_edit_oai'] });
    const req = { user: { id: 'test-user' }, body: { endpointOption: { agent } } };
    const file = { file_id: 'source', source, filepath: 'source.png', type: 'image/png' };
    await restoreImageArea(
      req,
      { file_id: 'source', shapes: [{ type: 'rect', x: 0, y: 0, width: 1, height: 0.5 }] },
      async () => [{ ...file, source: 'local', width: 8, height: 8 }],
    );
    if (source === 'database') {
      getFiles.mockRejectedValueOnce(new Error('database unavailable'));
    } else {
      getFiles.mockResolvedValueOnce(failure ? [file] : []);
    }
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn().mockRejectedValue(failure),
    });
    const [, tool] = createOpenAIImageTools({ isAgent: true, req, imageFiles: [file] });
    const [text] = await tool.func({ prompt: 'edit', image_ids: ['source'] });
    expect(text).toContain(code);
  });

  it('returns the normal error without leaking disk paths when the source file is missing', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    getFiles.mockResolvedValueOnce([
      { file_id: 'source', source: 'local', filepath: '/images/missing.png' },
    ]);
    const secretPath = '/srv/private/uploads/user-1/missing.png';
    const enoent = Object.assign(
      new Error(`ENOENT: no such file or directory, open '${secretPath}'`),
      {
        code: 'ENOENT',
      },
    );
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(
        async () =>
          new Readable({
            read() {
              this.destroy(enoent);
            },
          }),
      ),
    });
    const agent = Promise.resolve({ tools: ['image_gen_oai'] });
    const req = { user: { id: 'test-user' }, body: { endpointOption: { agent } } };
    await restoreImageArea(
      req,
      { file_id: 'source', shapes: [{ type: 'rect', x: 0, y: 0, width: 1, height: 0.5 }] },
      async () => [{ file_id: 'source', type: 'image/png', width: 8, height: 8 }],
    );
    const [, editTool] = createOpenAIImageTools({
      isAgent: true,
      req,
      imageFiles: [
        {
          file_id: 'source',
          source: 'local',
          filepath: '/images/missing.png',
          filename: 'missing.png',
          type: 'image/png',
        },
      ],
    });

    const [text, artifact] = await editTool.func({ prompt: 'edit it', image_ids: ['source'] });

    expect(text).toContain('image_edit_source_not_found');
    expect(text).not.toContain(secretPath);
    expect(artifact).toEqual({});
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('fails when the provider returns non-image or truncated PNG b64_json instead of claiming success', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'test-api-key';
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 37) & 255;
    }
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const cutPng = png.subarray(0, Math.floor(png.length * 0.4));
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from(VALID_PNG_B64, 'base64')])),
    });
    const [, editTool] = createOpenAIImageTools({
      isAgent: true,
      req: { user: { id: 'test-user' } },
      imageFiles: [
        {
          file_id: 'source',
          source: 'local',
          filepath: '/images/source.png',
          filename: 'source.png',
          type: 'image/png',
        },
      ],
    });

    for (const bad of [Buffer.from('not-an-image'), cutPng]) {
      axios.post.mockResolvedValue({
        data: { data: [{ b64_json: bad.toString('base64') }] },
      });
      const [text, artifact] = await editTool.func({ prompt: 'edit it', image_ids: ['source'] });
      expect(text).toMatch(/^Error: No image was returned/);
      expect(artifact).toEqual({});
    }
  });

  it('sends the user-provided key on Azure for image_gen_oai', async () => {
    process.env.IMAGE_GEN_OAI_API_KEY = 'user_provided';
    process.env.IMAGE_GEN_OAI_BASEURL = 'https://azure.example.com/openai/deployments/img';
    process.env.IMAGE_GEN_OAI_AZURE_API_VERSION = '2025-04-01-preview';
    const generate = jest.fn().mockResolvedValue({ data: [{ b64_json: VALID_PNG_B64 }] });
    OpenAI.mockImplementation(() => ({ images: { generate } }));

    const [genTool] = createOpenAIImageTools({
      isAgent: true,
      req: { user: { id: 'test-user' } },
      IMAGE_GEN_OAI_API_KEY: 'typed-user-azure-key',
    });
    await genTool.func({ prompt: 'a harbor' });

    expect(OpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'typed-user-azure-key',
        defaultHeaders: expect.objectContaining({ 'api-key': 'typed-user-azure-key' }),
      }),
    );
  });
});
