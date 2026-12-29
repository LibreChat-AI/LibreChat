const axios = require('axios');
const OpenAI = require('openai');
const { GoogleGenAI } = require('@google/genai');
const { logger } = require('@librechat/data-schemas');
const { createToolCredentials } = require('@librechat/api');
const { SearchClient } = require('@azure/search-documents');
const FluxAPI = require('../FluxAPI');
const AzureAISearch = require('../AzureAISearch');
const StableDiffusionAPI = require('../StableDiffusion');
const createGeminiImageTool = require('../GeminiImageGen');
const createOpenAIImageTools = require('../OpenAIImageTools');

jest.mock('axios');
jest.mock('openai', () => jest.fn());
jest.mock('@google/genai', () => ({ GoogleGenAI: jest.fn() }));
jest.mock('@azure/search-documents', () => ({
  AzureKeyCredential: jest.fn(),
  SearchClient: jest.fn(),
}));
jest.mock('~/models', () => ({
  spendTokens: jest.fn(),
  getFiles: jest.fn().mockResolvedValue([]),
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));

const FLUX_SECRET = 'made-up-flux-secret-9876543210';
const AZURE_SECRET = 'made-up-azure-secret-9876543210';
const GEMINI_SECRET = 'made-up-gemini-secret-9876543210';
const OAI_SECRET = 'MadeUpOaiSecret9876543210';
const REDACTED = '[secret]';

/** Serializes every argument passed to logger, including Error own properties that Winston JSON logs retain. */
function serializeLogCalls(methods = [logger.error, logger.warn, logger.debug, logger.info]) {
  return methods
    .flatMap((method) => method.mock.calls)
    .map((args) =>
      JSON.stringify(args, (_key, value) => {
        if (value instanceof Error) {
          return {
            name: value.name,
            message: value.message,
            stack: value.stack,
            ...Object.fromEntries(Object.entries(value)),
          };
        }
        return value;
      }),
    )
    .join('\n');
}

function makeGuardedTool(toolName, authFields, secretValues, createInstance) {
  const credentials = createToolCredentials({
    agent: { id: 'agent_1', secret_tools: [toolName] },
    userId: 'user-1',
    readAgentSecret: async () => secretValues,
    env: {},
  });
  const factories = credentials.guard({
    [toolName]: async () => {
      const values = await credentials.values(toolName, authFields);
      return createInstance(values);
    },
  });
  return factories[toolName]();
}

describe('built-in tool provider log cleaning', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const method of ['error', 'warn', 'info', 'debug']) {
      jest.spyOn(logger, method).mockImplementation(() => logger);
    }
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('cleans FluxAPI provider error logs while keeping tool, status, and cleaned text', async () => {
    jest.useFakeTimers();
    const flux = await makeGuardedTool(
      'flux',
      ['FLUX_API_KEY'],
      { FLUX_API_KEY: FLUX_SECRET },
      (values) => new FluxAPI({ ...values, isAgent: true, readRemoteFileBuffer: jest.fn() }),
    );

    // 1. Task status Error during polling
    axios.post.mockResolvedValueOnce({ data: { id: 'task-1' } });
    axios.get.mockResolvedValueOnce({
      status: 200,
      data: { status: 'Error', detail: `Task failed for ${FLUX_SECRET}` },
    });
    const taskPromise = flux._call({ prompt: 'a cat' });
    await jest.runAllTimersAsync();
    await taskPromise;

    // 2. Polling HTTP failure
    axios.post.mockResolvedValueOnce({ data: { id: 'task-2' } });
    axios.get.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 401'), {
        isAxiosError: true,
        response: { status: 401, data: { detail: `Invalid key ${FLUX_SECRET}` } },
      }),
    );
    const pollPromise = flux._call({ prompt: 'a cat' });
    await jest.runAllTimersAsync();
    await pollPromise;

    // 3. Finetune details HTTP failure
    axios.get
      .mockResolvedValueOnce({ data: { finetunes: [`ft-${FLUX_SECRET}`] } })
      .mockRejectedValueOnce(
        Object.assign(new Error('Request failed with status code 403'), {
          isAxiosError: true,
          response: { status: 403, data: { detail: `Denied ${FLUX_SECRET}` } },
        }),
      );
    await flux._call({ action: 'list_finetunes' });

    // 4. Finetuned task Error + polling failure
    axios.post.mockResolvedValueOnce({ data: { id: 'task-3' } });
    axios.get.mockResolvedValueOnce({
      status: 200,
      data: { status: 'Error', detail: `Finetuned error ${FLUX_SECRET}` },
    });
    const ftTaskPromise = flux._call({
      action: 'generate_finetuned',
      prompt: 'a cat',
      finetune_id: 'ft-1',
    });
    await jest.runAllTimersAsync();
    await ftTaskPromise;

    axios.post.mockResolvedValueOnce({ data: { id: 'task-4' } });
    axios.get.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 502'), {
        isAxiosError: true,
        response: { status: 502, data: `Upstream rejected ${FLUX_SECRET}` },
      }),
    );
    const ftPollPromise = flux._call({
      action: 'generate_finetuned',
      prompt: 'a cat',
      finetune_id: 'ft-1',
    });
    await jest.runAllTimersAsync();
    await ftPollPromise;

    const output = serializeLogCalls();
    expect(output).not.toContain(FLUX_SECRET);
    expect(output).toContain('flux');
    expect(output).toContain('401');
    expect(output).toContain('403');
    expect(output).toContain('502');
    expect(output).toContain(`Invalid key ${REDACTED}`);
    expect(output).toContain(`Denied ${REDACTED}`);
    expect(output).toContain(`Task failed for ${REDACTED}`);
    expect(output).toContain(`Finetuned error ${REDACTED}`);
    expect(output).toContain(`Upstream rejected ${REDACTED}`);
  });

  it('cleans AzureAISearch RestError logs while keeping tool, status, and cleaned text', async () => {
    const restError = Object.assign(new Error(`Unauthorized for ${AZURE_SECRET}`), {
      name: 'RestError',
      statusCode: 403,
      details: { error: { code: 'InvalidApiKey', message: `Key ${AZURE_SECRET} rejected` } },
    });
    SearchClient.mockImplementation(() => ({
      search: jest.fn().mockRejectedValue(restError),
    }));

    const search = await makeGuardedTool(
      'azure-ai-search',
      ['AZURE_AI_SEARCH_SERVICE_ENDPOINT', 'AZURE_AI_SEARCH_INDEX_NAME', 'AZURE_AI_SEARCH_API_KEY'],
      {
        AZURE_AI_SEARCH_SERVICE_ENDPOINT: 'https://example.search.windows.net',
        AZURE_AI_SEARCH_INDEX_NAME: 'docs',
        AZURE_AI_SEARCH_API_KEY: AZURE_SECRET,
      },
      (values) => new AzureAISearch(values),
    );

    const result = await search._call({ query: 'hello' });

    expect(result).toBe('There was an error with Azure AI Search.');
    const output = serializeLogCalls();
    expect(output).not.toContain(AZURE_SECRET);
    expect(output).toContain('azure-ai-search');
    expect(output).toContain('403');
    expect(output).toContain(`Key ${REDACTED} rejected`);
  });

  it('cleans StableDiffusion, GeminiImageGen, and OpenAIImageTools provider logs', async () => {
    // StableDiffusion: raw AxiosError
    axios.post.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 500'), {
        isAxiosError: true,
        response: { status: 500, data: { error: 'CUDA out of memory' } },
      }),
    );
    const sd = new StableDiffusionAPI({
      override: true,
      isAgent: true,
      userId: 'user-1',
      SD_WEBUI_URL: 'http://localhost:7860',
    });
    await sd._call({ prompt: 'a cat', negative_prompt: 'blur' });

    // GeminiImageGen: safety block carrying echoed secret from provider
    GoogleGenAI.mockImplementation(() => ({
      models: {
        generateContent: jest.fn().mockResolvedValue({
          candidates: [
            {
              safetyRatings: [{ blocked: true, category: `HARM_${GEMINI_SECRET}` }],
            },
          ],
        }),
      },
    }));
    const gemini = await makeGuardedTool(
      'gemini_image_gen',
      ['GEMINI_API_KEY'],
      { GEMINI_API_KEY: GEMINI_SECRET },
      (values) =>
        createGeminiImageTool({
          ...values,
          isAgent: true,
          req: { user: { id: 'user-1' } },
          userId: 'user-1',
        }),
    );
    await gemini._call({ prompt: 'a cat' });

    // OpenAIImageTools: URL download failure carrying echoed secret
    OpenAI.mockImplementation(() => ({
      images: {
        generate: jest.fn().mockResolvedValue({
          data: [{ url: `https://${OAI_SECRET}.example.test/out.png` }],
        }),
      },
    }));
    const [oaiGen] = await makeGuardedTool(
      'image_gen_oai',
      ['IMAGE_GEN_OAI_API_KEY'],
      { IMAGE_GEN_OAI_API_KEY: OAI_SECRET },
      (values) =>
        createOpenAIImageTools({
          ...values,
          isAgent: true,
          req: { user: { id: 'user-1' } },
          readRemoteFileBuffer: jest
            .fn()
            .mockRejectedValue(new Error(`upstream denied ${OAI_SECRET}`)),
        }),
    );
    await oaiGen._call({ prompt: 'a cat' });

    const output = serializeLogCalls();
    expect(output).not.toContain(GEMINI_SECRET);
    expect(output).not.toContain(OAI_SECRET);
    expect(output).not.toContain(OAI_SECRET.toLowerCase());
    expect(output).toContain('stable-diffusion');
    expect(output).toContain('500');
    expect(output).toContain('CUDA out of memory');
    expect(output).toContain(`HARM_${REDACTED}`);
    expect(output).toContain(`${REDACTED}.example.test`);
    expect(output).toContain(`upstream denied ${REDACTED}`);
  });
});
