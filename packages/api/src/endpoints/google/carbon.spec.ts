import { HumanMessage } from '@librechat/agents/langchain';
import { Providers, initializeModel } from '@librechat/agents';
import { AuthKeys, ThinkingLevel } from 'librechat-data-provider';
import { getGoogleTokenConfig } from './pricing';
import { getGoogleConfig } from './llm';

/**
 * https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-carbon (parameters)
 * https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/4-carbon (regions)
 * https://aistudio.google.com/docs/pricing#gemini-4-carbon (global rates)
 * https://cloud.google.com/vertex-ai/generative-ai/pricing (non-global rates)
 */
const rejected = {
  temperature: 0.2,
  topP: 0.3,
  topK: 20,
  thinkingBudget: 4096,
  maxReasoningTokens: 4096,
  presencePenalty: 0.5,
  frequencyPenalty: 0.5,
  candidateCount: 2,
  candidate_count: 2,
  n: 2,
  cachedContent: 'cachedContents/123',
  cached_content: 'cachedContents/123',
};

describe('Gemini 4 Carbon request contract', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_LOC;
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  describe.each([
    [Providers.GOOGLE, { [AuthKeys.GOOGLE_API_KEY]: 'test-key' }],
    [Providers.VERTEXAI, { [AuthKeys.GOOGLE_SERVICE_KEY]: { project_id: 'test-project' } }],
  ])('%s', (provider, credentials) => {
    it.each([
      [ThinkingLevel.unset, 'MEDIUM'],
      [ThinkingLevel.minimal, 'LOW'],
      [ThinkingLevel.low, 'LOW'],
      [ThinkingLevel.medium, 'MEDIUM'],
      [ThinkingLevel.high, 'HIGH'],
      [ThinkingLevel.xhigh, 'HIGH'],
    ])('normalizes thinking %s and excludes rejected parameters', (thinkingLevel, expected) => {
      for (const model of ['gemini-4-carbon', 'models/gemini-4-carbon-001']) {
        const result = getGoogleConfig(credentials, {
          modelOptions: {
            model,
            thinkingLevel,
            thinkingBudget: 4096,
            temperature: 0.2,
            topP: 0.3,
            topK: 20,
          },
          addParams: { ...rejected },
        });
        expect(result.provider).toBe(provider);
        expect(result.llmConfig).toMatchObject({
          thinkingConfig: { includeThoughts: true, thinkingLevel: expected },
        });
        for (const param of Object.keys(rejected)) {
          expect(result.llmConfig).not.toHaveProperty(param);
        }
        expect(result.llmConfig).not.toHaveProperty('thinkingConfig.thinkingBudget');
      }
    });

    it('defaults the restricted cyber model to high thinking', () => {
      const { llmConfig } = getGoogleConfig(credentials, {
        modelOptions: { model: 'gemini-4-carbon-cyber-permissive', temperature: 0.7 },
      });
      expect(llmConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'HIGH' } });
      expect(llmConfig).not.toHaveProperty('temperature');
    });

    it('normalizes an unspecified thinking level set by the administrator', () => {
      const { llmConfig } = getGoogleConfig(credentials, {
        modelOptions: { model: 'gemini-4-carbon' },
        defaultParams: { thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' },
      });
      expect(llmConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'MEDIUM' } });
    });
  });

  it('sends a body Google accepts', async () => {
    const bodies: Record<string, unknown>[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      bodies.push(await new Request(input, init).json());
      return Response.json({
        candidates: [
          { index: 0, content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    });
    const { llmConfig } = getGoogleConfig(
      { [AuthKeys.GOOGLE_API_KEY]: 'test-key' },
      {
        modelOptions: {
          model: 'gemini-4-carbon',
          thinkingLevel: ThinkingLevel.minimal,
          temperature: 0.2,
        },
        addParams: { ...rejected },
      },
    );
    const llm = initializeModel({
      provider: Providers.GOOGLE,
      clientOptions: {
        ...llmConfig,
        model: 'gemini-4-carbon',
        safetySettings: undefined,
        streaming: false,
      },
    });
    await llm.invoke([new HumanMessage('Hello')]);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
    });
    for (const param of ['temperature', 'topP', 'topK', 'presencePenalty', 'frequencyPenalty']) {
      expect(bodies[0]).not.toHaveProperty(`generationConfig.${param}`);
    }
    expect(bodies[0]).not.toHaveProperty('generationConfig.thinkingConfig.thinkingBudget');
    expect(bodies[0]).not.toHaveProperty('cachedContent');
  });

  it.each([
    [undefined, 'global', 'aiplatform.googleapis.com'],
    ['global', 'global', 'aiplatform.googleapis.com'],
    ['eu', 'eu', 'aiplatform.eu.rep.googleapis.com'],
    ['us', 'us', 'aiplatform.us.rep.googleapis.com'],
    ['europe-west4', 'eu', 'aiplatform.eu.rep.googleapis.com'],
    ['us-central1', 'us', 'aiplatform.us.rep.googleapis.com'],
  ])('serves a configured %s location from %s', (configured, location, endpoint) => {
    if (configured) process.env.GOOGLE_LOC = configured;
    for (const model of ['gemini-4-carbon', 'gemini-4-carbon-cyber-permissive']) {
      const result = getGoogleConfig(
        { [AuthKeys.GOOGLE_SERVICE_KEY]: { project_id: 'test-project' } },
        { modelOptions: { model } },
      );
      expect(result.llmConfig).toMatchObject({ location, endpoint });
    }
  });

  it.each([
    [undefined, 4, 0.2, 20],
    ['global', 4, 0.2, 20],
    ['eu', 4.4, 0.22, 22],
    ['us', 4.4, 0.22, 22],
  ] as const)('resolves billing rates for %s', (location, prompt, read, completion) => {
    for (const model of ['models/gemini-4-carbon', 'gemini-4-carbon-cyber-permissive']) {
      expect(getGoogleTokenConfig(model, undefined, location)).toEqual({
        prompt,
        completion,
        read,
        cacheRead: read,
      });
    }
  });
});
