import { logger } from '@librechat/data-schemas';
import {
  configSchema,
  FileSources,
  Verbosity,
  EModelEndpoint,
  ReasoningMode,
  ReasoningEffort,
  ReasoningContext,
  ReasoningSummary,
  ReasoningParameterFormat,
} from 'librechat-data-provider';
import type * as t from '~/types';
import {
  getOpenAILLMConfig,
  extractDefaultParams,
  applyDefaultParams,
  takesReasoningEffort,
  clearSamplingControls,
} from './llm';
import { getOpenAIEndpointParameters } from './parameters';

describe('getOpenAILLMConfig', () => {
  describe('built-in OpenAI addParams.useResponsesApi', () => {
    const endpoint = EModelEndpoint.openAI;
    const configure = (addParams: object, modelOptions = {}) => {
      const config = configSchema.parse({ version: '1.3.0', endpoints: { openAI: { addParams } } });
      return getOpenAILLMConfig({
        endpoint,
        streaming: true,
        apiKey: 'test',
        baseURL: 'https://gateway.internal/v1',
        modelOptions: { model: 'gpt-6-luna', ...modelOptions },
        ...getOpenAIEndpointParameters(
          {
            config: {},
            fileStrategy: FileSources.local,
            imageOutputType: 'png',
            endpoints: { openAI: { addParams: config.endpoints?.openAI?.addParams } },
          },
          endpoint,
        ),
      }).llmConfig;
    };

    it('sends every request behind a reverse proxy to the Responses API', () => {
      expect(configure({ useResponsesApi: true }).useResponsesApi).toBe(true);
      expect(configure({ useResponsesApi: true }, { useResponsesApi: false }).useResponsesApi).toBe(
        true,
      );
    });

    it('leaves the choice to the request when unset', () => {
      expect(configure({}).useResponsesApi).toBeUndefined();
      expect(configure({}, { useResponsesApi: true }).useResponsesApi).toBe(true);
    });

    it('rejects a value that is not a boolean', () => {
      expect(() => configure({ useResponsesApi: 'yes' })).toThrow();
    });
  });

  describe('OpenAI prompt cache lifetime', () => {
    const endpoint = EModelEndpoint.openAI;
    const base = { apiKey: 'test', streaming: true, endpoint, modelOptions: { model: 'gpt-5.6' } };
    const options = { ttl: '12h', mode: 'implicit' };
    const addParams = { prompt_cache_options: options };

    it('keeps the provider default unless the administrator sets a lifetime', () => {
      expect(getOpenAILLMConfig(base).llmConfig.modelKwargs?.prompt_cache_options).toBeUndefined();
      const config = configSchema.parse({ version: '1.3.0', endpoints: { openAI: { addParams } } });
      const { llmConfig } = getOpenAILLMConfig({
        ...base,
        ...getOpenAIEndpointParameters(
          {
            config: {},
            fileStrategy: FileSources.local,
            imageOutputType: 'png',
            endpoints: { openAI: { addParams: config.endpoints?.openAI?.addParams } },
          },
          endpoint,
        ),
      });
      expect(llmConfig.modelKwargs?.prompt_cache_options).toEqual(options);
    });

    it.each([
      { modelOptions: { model: 'gpt-5.5', useResponsesApi: true } },
      { modelOptions: { model: 'gpt-5.6', useResponsesApi: false } },
      { endpoint: EModelEndpoint.azureOpenAI },
      { endpoint: 'custom', baseURL: 'https://api.openai.com/v1' },
      { useOpenRouter: true },
      { baseURL: 'https://proxy.example/v1' },
      { addParams: { prompt_cache_options: { ttl: '1h' } } },
      { addParams: { modelKwargs: { ...addParams, model: 'gpt-4o' } } },
    ])('omits unsupported options for %j', (overrides) => {
      const { llmConfig } = getOpenAILLMConfig({
        ...base,
        modelOptions: { ...base.modelOptions, useResponsesApi: true },
        addParams,
        ...overrides,
      });
      expect(llmConfig.modelKwargs?.prompt_cache_options).toBeUndefined();
    });
  });

  describe('Basic Configuration', () => {
    it('should create a basic configuration with required fields', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
        },
      });

      expect(result.llmConfig).toHaveProperty('apiKey', 'test-api-key');
      expect(result.llmConfig).toHaveProperty('model', 'gpt-4');
      expect(result.llmConfig).toHaveProperty('streaming', true);
      expect(result.tools).toEqual([]);
    });

    it('should handle model options including temperature and penalties', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: 0.7,
          frequency_penalty: 0.5,
          presence_penalty: 0.3,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.7);
      expect(result.llmConfig).toHaveProperty('frequencyPenalty', 0.5);
      expect(result.llmConfig).toHaveProperty('presencePenalty', 0.3);
    });

    it('should handle max_tokens conversion to maxTokens', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          max_tokens: 4096,
        },
      });

      expect(result.llmConfig).toHaveProperty('maxTokens', 4096);
      expect(result.llmConfig).not.toHaveProperty('max_tokens');
    });
  });

  describe('Empty String Handling (Issue Fix)', () => {
    it('should remove empty string values for numeric parameters', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: '' as unknown as number,
          topP: '' as unknown as number,
          max_tokens: '' as unknown as number,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('temperature');
      expect(result.llmConfig).not.toHaveProperty('topP');
      expect(result.llmConfig).not.toHaveProperty('maxTokens');
      expect(result.llmConfig).not.toHaveProperty('max_tokens');
    });

    it('should remove empty string values for frequency and presence penalties', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          frequency_penalty: '' as unknown as number,
          presence_penalty: '' as unknown as number,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('frequencyPenalty');
      expect(result.llmConfig).not.toHaveProperty('presencePenalty');
      expect(result.llmConfig).not.toHaveProperty('frequency_penalty');
      expect(result.llmConfig).not.toHaveProperty('presence_penalty');
    });

    it('should preserve valid numeric values while removing empty strings', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: 0.7,
          topP: '' as unknown as number,
          max_tokens: 4096,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.7);
      expect(result.llmConfig).not.toHaveProperty('topP');
      expect(result.llmConfig).toHaveProperty('maxTokens', 4096);
    });

    it('should preserve zero values (not treat them as empty)', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: 0,
          frequency_penalty: 0,
          presence_penalty: 0,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0);
      expect(result.llmConfig).toHaveProperty('frequencyPenalty', 0);
      expect(result.llmConfig).toHaveProperty('presencePenalty', 0);
    });
  });

  describe('OpenAI Reasoning Models (o1/o3/gpt-5)', () => {
    const reasoningModels = [
      'o1',
      'o1-mini',
      'o1-preview',
      'o1-pro',
      'o3',
      'o3-mini',
      'gpt-5',
      'gpt-5-pro',
      'gpt-5-turbo',
    ];

    const excludedParams = [
      'frequencyPenalty',
      'presencePenalty',
      'temperature',
      'topP',
      'logitBias',
      'n',
      'logprobs',
    ];

    it.each(reasoningModels)(
      'should exclude unsupported parameters for reasoning model: %s',
      (model) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          modelOptions: {
            model,
            temperature: 0.7,
            frequency_penalty: 0.5,
            presence_penalty: 0.3,
            topP: 0.9,
            logitBias: { '50256': -100 },
            n: 2,
            logprobs: true,
          } as Partial<t.OpenAIParameters>,
        });

        excludedParams.forEach((param) => {
          expect(result.llmConfig).not.toHaveProperty(param);
        });

        expect(result.llmConfig).toHaveProperty('model', model);
        expect(result.llmConfig).toHaveProperty('streaming', true);
      },
    );

    it('should preserve maxTokens for reasoning models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'o1',
          max_tokens: 4096,
          temperature: 0.7,
        },
      });

      expect(result.llmConfig).toHaveProperty('maxTokens', 4096);
      expect(result.llmConfig).not.toHaveProperty('temperature');
    });

    it('should preserve other valid parameters for reasoning models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'o1',
          max_tokens: 8192,
          stop: ['END'],
        },
      });

      expect(result.llmConfig).toHaveProperty('maxTokens', 8192);
      expect(result.llmConfig).toHaveProperty('stop', ['END']);
    });

    it('should handle GPT-5 max_tokens conversion to max_completion_tokens', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-5',
          max_tokens: 8192,
          stop: ['END'],
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('max_completion_tokens', 8192);
      expect(result.llmConfig).not.toHaveProperty('maxTokens');
      expect(result.llmConfig).toHaveProperty('stop', ['END']);
    });

    it('should combine user dropParams with reasoning exclusion params', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'o3-mini',
          temperature: 0.7,
          stop: ['END'],
        },
        dropParams: ['stop'],
      });

      expect(result.llmConfig).not.toHaveProperty('temperature');
      expect(result.llmConfig).not.toHaveProperty('stop');
    });

    it('should NOT exclude parameters for non-reasoning models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4-turbo',
          temperature: 0.7,
          frequency_penalty: 0.5,
          presence_penalty: 0.3,
          topP: 0.9,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.7);
      expect(result.llmConfig).toHaveProperty('frequencyPenalty', 0.5);
      expect(result.llmConfig).toHaveProperty('presencePenalty', 0.3);
      expect(result.llmConfig).toHaveProperty('topP', 0.9);
    });

    it('should NOT exclude parameters for gpt-5.x versioned models (they support sampling params)', () => {
      const versionedModels = ['gpt-5.1', 'gpt-5.1-turbo', 'gpt-5.2', 'gpt-5.5-preview'];

      versionedModels.forEach((model) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          modelOptions: {
            model,
            temperature: 0.7,
            frequency_penalty: 0.5,
            presence_penalty: 0.3,
            topP: 0.9,
          },
        });

        expect(result.llmConfig).toHaveProperty('temperature', 0.7);
        expect(result.llmConfig).toHaveProperty('frequencyPenalty', 0.5);
        expect(result.llmConfig).toHaveProperty('presencePenalty', 0.3);
        expect(result.llmConfig).toHaveProperty('topP', 0.9);
      });
    });

    it('should NOT exclude parameters for gpt-5-chat (it supports sampling params)', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-5-chat',
          temperature: 0.7,
          frequency_penalty: 0.5,
          presence_penalty: 0.3,
          topP: 0.9,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.7);
      expect(result.llmConfig).toHaveProperty('frequencyPenalty', 0.5);
      expect(result.llmConfig).toHaveProperty('presencePenalty', 0.3);
      expect(result.llmConfig).toHaveProperty('topP', 0.9);
    });

    it('should handle reasoning models with reasoning_effort parameter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'o1',
          reasoning_effort: ReasoningEffort.high,
          temperature: 0.7,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig).not.toHaveProperty('temperature');
    });
  });

  describe('OpenAI Web Search Models', () => {
    it('should exclude parameters for gpt-4o search models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4o-search-preview',
          temperature: 0.7,
          top_p: 0.9,
          seed: 42,
        } as Partial<t.OpenAIParameters>,
      });

      expect(result.llmConfig).not.toHaveProperty('temperature');
      expect(result.llmConfig).not.toHaveProperty('top_p');
      expect(result.llmConfig).not.toHaveProperty('seed');
    });

    it('should preserve max_tokens for search models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4o-search',
          max_tokens: 4096,
          temperature: 0.7,
        },
      });

      expect(result.llmConfig).toHaveProperty('maxTokens', 4096);
      expect(result.llmConfig).not.toHaveProperty('temperature');
    });
  });

  describe('Web Search Functionality', () => {
    it('should enable web search with Responses API', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          web_search: true,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.tools).toContainEqual({ type: 'web_search' });
    });

    it('should handle web search with OpenRouter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'gpt-4',
          web_search: true,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('plugins', [{ id: 'web' }]);
      expect(result.llmConfig).toHaveProperty('include_reasoning', true);
    });

    it('should combine web search plugins and reasoning object for OpenRouter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-3-sonnet',
          reasoning_effort: ReasoningEffort.high,
          web_search: true,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
      expect(result.llmConfig).not.toHaveProperty('include_reasoning');
      expect(result.llmConfig.modelKwargs).toHaveProperty('plugins', [{ id: 'web' }]);
    });

    it('should disable web search via dropParams', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          web_search: true,
        },
        dropParams: ['web_search'],
      });

      expect(result.tools).not.toContainEqual({ type: 'web_search' });
    });

    it.each([
      ['a saved false on the native endpoint', { useResponsesApi: false }, {}],
      [
        'a direct Chat Completions URL',
        {},
        { directEndpoint: true, baseURL: 'https://gateway.example.com/v1/chat/completions' },
      ],
    ])(
      'should keep Chat Completions without the web_search tool after %s',
      (_case, modelOptions, options) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.openAI,
          ...options,
          modelOptions: { model: 'gpt-4.1', web_search: true, ...modelOptions },
        });

        expect(result.llmConfig.useResponsesApi).not.toBe(true);
        expect(result.tools).toEqual([]);
      },
    );

    it('should log an info message when web_search switches a custom endpoint to the Responses API', () => {
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation();
      try {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: 'OVHcloud',
          baseURL: 'https://custom.example.com/v1',
          modelOptions: { model: 'qwen3.5-397b', web_search: true },
        });

        expect(result.llmConfig.useResponsesApi).toBe(true);
        expect(result.tools).toContainEqual({ type: 'web_search' });
        expect(infoSpy).toHaveBeenCalledWith(
          expect.stringContaining('Enabling web_search switched endpoint "OVHcloud"'),
        );
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('should suppress the Responses API switch log for first-party, already-enabled, opted-out, OpenRouter, or silent configs', () => {
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation();
      try {
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.openAI,
          modelOptions: { model: 'gpt-4.1', web_search: true },
        });
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.custom,
          baseURL: 'https://custom.example.com/v1',
          modelOptions: { model: 'custom-model', web_search: true, useResponsesApi: true },
        });
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.custom,
          baseURL: 'https://custom.example.com/v1',
          modelOptions: { model: 'custom-model', web_search: true, useResponsesApi: false },
        });
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.custom,
          baseURL: 'https://custom.example.com/v1',
          dropParams: ['useResponsesApi'],
          modelOptions: { model: 'custom-model', web_search: true },
        });
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: 'OpenRouter',
          baseURL: 'https://openrouter.ai/api/v1',
          useOpenRouter: true,
          modelOptions: { model: 'openai/gpt-4.1', web_search: true },
        });
        getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.custom,
          baseURL: 'https://custom.example.com/v1',
          silent: true,
          modelOptions: { model: 'custom-model', web_search: true },
        });

        expect(infoSpy).not.toHaveBeenCalled();
      } finally {
        infoSpy.mockRestore();
      }
    });
  });

  describe('GPT-5 max_tokens Handling', () => {
    it('should convert maxTokens to max_completion_tokens for GPT-5 models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-5',
          max_tokens: 8192,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('max_completion_tokens', 8192);
      expect(result.llmConfig).not.toHaveProperty('maxTokens');
    });

    it('should convert maxTokens to max_output_tokens for GPT-5 with Responses API', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-5',
          max_tokens: 8192,
        },
        addParams: {
          useResponsesApi: true,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('max_output_tokens', 8192);
      expect(result.llmConfig).not.toHaveProperty('maxTokens');
    });
  });

  describe('Reasoning Parameters', () => {
    /** The Chat Completions client never reads a flat `reasoning_effort`. */
    it('should send reasoning_effort through modelKwargs for the OpenAI endpoint', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'o1',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should pass reasoning_effort through modelKwargs for custom endpoints', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        modelOptions: {
          model: 'provider/reasoning-model',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should support reasoning object passthrough for custom endpoints', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
        modelOptions: {
          model: 'provider/reasoning-model',
          reasoning_effort: ReasoningEffort.high,
          reasoning_summary: ReasoningSummary.concise,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
        summary: ReasoningSummary.concise,
      });
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should include reasoning_mode and reasoning_context in the custom reasoning object', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
        modelOptions: {
          model: 'provider/gpt-5.6',
          reasoning_effort: ReasoningEffort.high,
          reasoning_mode: ReasoningMode.pro,
          reasoning_context: ReasoningContext.all_turns,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
        mode: ReasoningMode.pro,
        context: ReasoningContext.all_turns,
      });
      expect(result.llmConfig).not.toHaveProperty('reasoning_mode');
      expect(result.llmConfig).not.toHaveProperty('reasoning_context');
    });

    it('should apply reasoning format to default reasoning params', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
        defaultParams: {
          reasoning_effort: ReasoningEffort.low,
          reasoning_summary: ReasoningSummary.concise,
        },
        modelOptions: {
          model: 'provider/reasoning-model',
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.low,
        summary: ReasoningSummary.concise,
      });
      expect(result.llmConfig.modelKwargs).not.toHaveProperty('reasoning_effort');
    });

    it('should let addParams reasoning override default reasoning params before formatting', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
        defaultParams: {
          reasoning_effort: ReasoningEffort.low,
        },
        addParams: {
          reasoning_effort: ReasoningEffort.high,
        },
        modelOptions: {
          model: 'provider/reasoning-model',
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
      expect(result.llmConfig.modelKwargs).not.toHaveProperty('reasoning_effort');
    });

    it('should allow custom endpoints to disable reasoning passthrough', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.disabled,
        modelOptions: {
          model: 'provider/reasoning-model',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should use Responses API reasoning when web_search enables Responses API', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        modelOptions: {
          model: 'provider/reasoning-model',
          reasoning_effort: ReasoningEffort.high,
          reasoning_summary: ReasoningSummary.concise,
          web_search: true,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
        summary: ReasoningSummary.concise,
      });
      expect(result.tools).toContainEqual({ type: 'web_search' });
    });

    it('should remove reasoning kwargs for GPT-4o search models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        modelOptions: {
          model: 'gpt-4o-search',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should honor dropParams after reasoning object conversion', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
        dropParams: ['reasoning_effort'],
        modelOptions: {
          model: 'provider/reasoning-model',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should use reasoning object when useResponsesApi is true', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'o1',
          reasoning_effort: ReasoningEffort.medium,
          reasoning_summary: ReasoningSummary.detailed,
        },
        addParams: {
          useResponsesApi: true,
        },
      });

      expect(result.llmConfig).toHaveProperty('reasoning');
      expect(result.llmConfig.reasoning).toEqual({
        effort: ReasoningEffort.medium,
        summary: ReasoningSummary.detailed,
      });
    });

    it('should build the OpenAI Responses reasoning object from mode and context alone', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6',
          reasoning_mode: ReasoningMode.pro,
          reasoning_context: ReasoningContext.current_turn,
          useResponsesApi: true,
        },
      });

      expect(result.llmConfig.reasoning).toEqual({
        mode: ReasoningMode.pro,
        context: ReasoningContext.current_turn,
      });
    });

    it('should omit reasoning_mode and reasoning_context on OpenAI Chat Completions', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6',
          reasoning_effort: ReasoningEffort.high,
          reasoning_mode: ReasoningMode.pro,
          reasoning_context: ReasoningContext.all_turns,
          /** Explicit opt-out: GPT-5.6 reasoning otherwise defaults to the Responses API */
          useResponsesApi: false,
        },
      });

      /** Chat Completions uses reasoning_effort; mode/context are Responses-only
       *  and must never leak as top-level params or a reasoning object. */
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig.modelKwargs).toEqual({ reasoning_effort: ReasoningEffort.high });
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig).not.toHaveProperty('reasoning_mode');
      expect(result.llmConfig).not.toHaveProperty('reasoning_context');
    });
  });

  describe('GPT-6 Astra Responses API routing', () => {
    const astraConfig = (overrides: Record<string, unknown> = {}) =>
      getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: { model: 'gpt-6-astra' },
        ...overrides,
      });

    it('routes every Astra turn to the Responses API, not only reasoning ones', () => {
      expect(astraConfig().llmConfig).toHaveProperty('useResponsesApi', true);
    });

    /**
     * The reason routing is decided here rather than at invocation time: the
     * max-tokens field is shaped from `useResponsesApi`, so switching APIs later
     * would send `max_completion_tokens` to an endpoint expecting
     * `max_output_tokens`.
     */
    it('shapes max tokens for the API it actually uses', () => {
      const result = astraConfig({
        modelOptions: { model: 'gpt-6-astra', max_tokens: 4096 },
      });
      const kwargs = (result.llmConfig.modelKwargs ?? {}) as Record<string, unknown>;
      expect(kwargs).not.toHaveProperty('max_completion_tokens');
      expect(kwargs.max_output_tokens ?? result.llmConfig.maxTokens).toBeDefined();
    });

    it('keeps routing when a drop rule only clears reasoning_effort', () => {
      /**
       * Unlike the GPT-5.6 default, Astra's routing is not reasoning-driven, so
       * a rule clearing an unsupported stored effort must not disable it.
       */
      expect(astraConfig({ dropParams: ['reasoning_effort'] }).llmConfig).toHaveProperty(
        'useResponsesApi',
        true,
      );
    });

    it('respects an explicit opt-out', () => {
      expect(astraConfig({ dropParams: ['useResponsesApi'] }).llmConfig).not.toHaveProperty(
        'useResponsesApi',
        true,
      );
    });

    it('leaves a custom gateway on its configured path', () => {
      expect(astraConfig({ baseURL: 'https://gateway.internal/v1' }).llmConfig).not.toHaveProperty(
        'useResponsesApi',
        true,
      );
    });

    it('does not change routing for other models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: { model: 'gpt-5.5' },
      });
      expect(result.llmConfig).not.toHaveProperty('useResponsesApi', true);
    });
  });

  describe('First-party endpoint declaration', () => {
    /**
     * The agents SDK gates its model-specific request constraints on this flag
     * and defaults them off, rather than inferring the endpoint from a base
     * URL. Only this layer can tell a faithful first-party route from a
     * gateway, so the decision is made here and declared downstream.
     */
    const configFor = (overrides: Record<string, unknown> = {}) =>
      getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: { model: 'gpt-6-astra' },
        ...overrides,
      });

    it('declares the first-party endpoint for canonical OpenAI', () => {
      expect(configFor().llmConfig).toHaveProperty('firstPartyEndpoint', true);
    });

    it('declares it for an explicit api.openai.com base URL', () => {
      expect(configFor({ baseURL: 'https://api.openai.com/v1' }).llmConfig).toHaveProperty(
        'firstPartyEndpoint',
        true,
      );
    });

    it('does not declare it for Azure without a base URL or native options', () => {
      expect(configFor({ endpoint: EModelEndpoint.azureOpenAI }).llmConfig).not.toHaveProperty(
        'firstPartyEndpoint',
      );
    });

    it('does not declare it for a custom gateway base URL', () => {
      expect(configFor({ baseURL: 'https://gateway.internal/v1' }).llmConfig).not.toHaveProperty(
        'firstPartyEndpoint',
      );
    });

    it('does not declare it for a non-OpenAI endpoint', () => {
      expect(configFor({ endpoint: EModelEndpoint.custom }).llmConfig).not.toHaveProperty(
        'firstPartyEndpoint',
      );
    });
  });

  describe('Azure Astra routing', () => {
    const azure = {
      azureOpenAIApiInstanceName: 'test-instance',
      azureOpenAIApiDeploymentName: 'production-deployment',
      azureOpenAIApiVersion: '2025-04-01-preview',
      azureOpenAIApiKey: 'test-api-key',
    };
    const azureConfig = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
      getOpenAILLMConfig({
        azure,
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.azureOpenAI,
        modelOptions: { model: 'gpt-6-astra', max_tokens: 2048 },
        ...overrides,
      });

    it.each([
      undefined,
      'https://${INSTANCE_NAME}.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}',
      'https://test-instance.openai.azure.com/openai/v1',
      'https://test-instance.services.ai.azure.com/openai/v1',
      'https://test-instance.cognitiveservices.azure.com/openai/v1',
      'https://test-instance.openai.azure.us/openai/v1',
      'https://test-instance.openai.azure.cn/openai/v1',
    ])('routes Azure Astra to Responses at %s and retains its model identity', (baseURL) => {
      expect(azureConfig({ baseURL }).llmConfig).toMatchObject({
        model: 'gpt-6-astra',
        useResponsesApi: true,
        firstPartyEndpoint: true,
        modelKwargs: { model: 'production-deployment', max_output_tokens: 2048 },
      });
    });

    it.each([
      { modelOptions: { model: 'gpt-6-astra-2026-09-03', max_tokens: 2048 } },
      { modelOptions: { model: 'gpt-4.1', max_tokens: 2048 }, addParams: { model: 'gpt-6-astra' } },
      { dropParams: ['reasoning_effort'] },
      { reasoningFormat: ReasoningParameterFormat.disabled },
    ])('routes using the effective model independently of reasoning: %j', (overrides) => {
      expect(azureConfig(overrides).llmConfig.useResponsesApi).toBe(true);
    });

    it.each([
      { modelOptions: { model: 'gpt-6-astra', max_tokens: 2048, useResponsesApi: false } },
      { addParams: { useResponsesApi: false } },
      { dropParams: ['useResponsesApi'] },
    ])('keeps Astra constraints on an explicit Chat Completions opt-out: %j', (overrides) => {
      const { llmConfig } = azureConfig(overrides);
      expect(llmConfig.useResponsesApi).not.toBe(true);
      expect(llmConfig).toMatchObject({
        model: 'gpt-6-astra',
        firstPartyEndpoint: true,
        azureOpenAIApiDeploymentName: 'production-deployment',
        modelKwargs: { model: 'production-deployment', max_completion_tokens: 2048 },
      });
    });

    it.each([
      { modelOptions: { model: 'gpt-5.4-mini' } },
      { addParams: { model: 'gpt-5.4-mini' } },
    ])('leaves other Azure models on the deployment name: %j', (overrides) => {
      const { llmConfig } = azureConfig(overrides);
      expect(llmConfig.useResponsesApi).not.toBe(true);
      expect(llmConfig).toMatchObject({
        model: 'production-deployment',
        firstPartyEndpoint: true,
      });
      expect(llmConfig.modelKwargs?.model).toBeUndefined();
    });

    it.each([
      'https://gateway.internal/openai/v1',
      'https://test-instance.openai.azure.com.example.org/openai/v1',
      'https://openai.azure.com/openai/v1',
      'not-a-url',
    ])('leaves gateway routing and request constraints unchanged: %s', (baseURL) => {
      const { llmConfig } = azureConfig({ baseURL });
      expect(llmConfig.useResponsesApi).not.toBe(true);
      expect(llmConfig.firstPartyEndpoint).toBeUndefined();
      expect(llmConfig.model).toBe('production-deployment');
    });
  });

  describe('Azure serverless resource-v1 routing', () => {
    const modelOptions = {
      model: 'gpt-6.1-sol',
      reasoning_effort: ReasoningEffort.high,
      temperature: 0.7,
      topP: 0.9,
    };
    const config = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
      getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: false,
        endpoint: EModelEndpoint.azureOpenAI,
        baseURL: 'https://test-instance.openai.azure.com/openai/v1',
        modelOptions,
        ...overrides,
      }).llmConfig;

    it.each([
      'https://test-instance.openai.azure.com/openai/v1',
      'https://test-instance.services.ai.azure.com/openai/v1/',
      'https://test-instance.cognitiveservices.azure.com/openai/v1',
      'https://test-instance.openai.azure.us/openai/v1',
      'https://test-instance.openai.azure.cn/openai/v1',
    ])('defaults to Responses and clears sampling with reasoning at %s', (baseURL) => {
      const result = config({ baseURL });
      expect(result).toMatchObject({
        firstPartyEndpoint: true,
        useResponsesApi: true,
        reasoning: { effort: ReasoningEffort.high },
      });
      expect(result).not.toHaveProperty('temperature');
      expect(result).not.toHaveProperty('topP');
    });

    it('retains sampling when reasoning is explicitly disabled', () => {
      expect(
        config({ modelOptions: { ...modelOptions, reasoning_effort: ReasoningEffort.none } }),
      ).toMatchObject({
        useResponsesApi: true,
        reasoning: { effort: ReasoningEffort.none },
        temperature: 0.7,
        topP: 0.9,
      });
    });

    it('applies first-party constraints with an explicit Responses opt-in', () => {
      const result = config({ addParams: { useResponsesApi: true } });
      expect(result).toMatchObject({ firstPartyEndpoint: true, useResponsesApi: true });
      expect(result).not.toHaveProperty('temperature');
      expect(result).not.toHaveProperty('topP');
    });

    it.each([
      { overrides: { modelOptions: { ...modelOptions, useResponsesApi: false } }, route: false },
      { overrides: { addParams: { useResponsesApi: false } }, route: false },
      { overrides: { dropParams: ['useResponsesApi'] }, route: undefined },
    ])('keeps the explicit Chat Completions choice $overrides', ({ overrides, route }) => {
      const result = config(overrides);
      expect(result.useResponsesApi).toBe(route);
      expect(result).toMatchObject({
        firstPartyEndpoint: true,
        temperature: 0.7,
        topP: 0.9,
        modelKwargs: { reasoning_effort: ReasoningEffort.high },
      });
    });

    it.each([
      'https://gateway.internal/openai/v1',
      'https://test-instance.openai.azure.com.example.org/openai/v1',
      'https://openai.azure.com/openai/v1',
      'https://test-instance.services.ai.azure.com/api/projects/project/openai/v1',
      'https://test-instance.openai.azure.com/openai/deployments/test-model',
      'https://test-instance.openai.azure.com/openai/v1/chat/completions',
      'http://test-instance.openai.azure.com/openai/v1',
      'not-a-url',
    ])('leaves non-resource-v1 routing and sampling unchanged at %s', (baseURL) => {
      const result = config({ baseURL });
      expect(result.firstPartyEndpoint).toBeUndefined();
      expect(result.useResponsesApi).toBeUndefined();
      expect(result).toMatchObject({ temperature: 0.7, topP: 0.9 });
    });
  });

  describe('GPT-5.6 Responses API Requirement', () => {
    it.each(['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6'])(
      'should default to Responses API for %s when reasoning_effort is set',
      (model) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.openAI,
          modelOptions: {
            model,
            reasoning_effort: ReasoningEffort.high,
          },
        });

        expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
        expect(result.llmConfig.reasoning).toEqual({ effort: ReasoningEffort.high });
        expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      },
    );

    it.each(['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6'])(
      'should default to Responses API for %s without reasoning params',
      (model) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.openAI,
          modelOptions: { model },
        });

        expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
        expect(result.llmConfig).not.toHaveProperty('reasoning');
        expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      },
    );

    it('should default to Responses API when reasoning_effort is unset', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.unset,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
    });

    /** GPT-5.6 defaults to the Responses API whatever the effort, so `none`
     * reaches OpenAI there as `reasoning.effort`. */
    it('should default to Responses API when reasoning_effort is none', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.none,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({ effort: ReasoningEffort.none });
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should default to Responses API when only reasoning_mode is set', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6',
          reasoning_mode: ReasoningMode.pro,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({ mode: ReasoningMode.pro });
    });

    it('should shape token and verbosity params for the Responses API without reasoning params', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6',
          max_tokens: 2048,
          verbosity: Verbosity.low,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.modelKwargs).toEqual({
        max_output_tokens: 2048,
        text: { format: { type: 'text' }, verbosity: Verbosity.low },
      });
    });

    it('should respect an explicit useResponsesApi: false without reasoning params', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          useResponsesApi: false,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', false);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
    });

    it.each([
      [
        'a custom gateway base URL',
        { endpoint: EModelEndpoint.openAI, baseURL: 'https://gw.test/v1' },
      ],
      ['OpenRouter', { endpoint: EModelEndpoint.openAI, useOpenRouter: true }],
      ['a custom endpoint', { endpoint: 'custom' }],
      [
        'a useResponsesApi drop',
        { endpoint: EModelEndpoint.openAI, dropParams: ['useResponsesApi'] },
      ],
      [
        'a disabled reasoning format',
        { endpoint: EModelEndpoint.openAI, reasoningFormat: ReasoningParameterFormat.disabled },
      ],
    ])('should NOT default to Responses API for %s without reasoning params', (_name, config) => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: { model: 'gpt-5.6-terra' },
        ...config,
      });

      expect(result.llmConfig.useResponsesApi).not.toBe(true);
    });

    it('should respect an explicit useResponsesApi: false', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
          useResponsesApi: false,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', false);
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig).not.toHaveProperty('reasoning');
    });

    /** Azure takes tools on Chat Completions while no effort is sent, and refuses them with one. */
    describe('on Azure', () => {
      const azure = {
        azureOpenAIApiInstanceName: 'test-instance',
        azureOpenAIApiDeploymentName: 'production-deployment',
        azureOpenAIApiVersion: '2024-12-01-preview',
        azureOpenAIApiKey: 'test-api-key',
      };
      const configure = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
        getOpenAILLMConfig({
          azure,
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.azureOpenAI,
          modelOptions: { model: 'gpt-5.6-luna', reasoning_effort: ReasoningEffort.high },
          ...overrides,
        }).llmConfig;

      it.each(['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
        'defaults %s to the Responses API when an effort is sent',
        (model) => {
          const llmConfig = configure({
            modelOptions: { model, max_tokens: 2048, reasoning_effort: ReasoningEffort.low },
          });

          expect(llmConfig).toMatchObject({
            useResponsesApi: true,
            reasoning: { effort: ReasoningEffort.low },
            model: 'production-deployment',
            modelKwargs: { max_output_tokens: 2048 },
          });
        },
      );

      it.each([
        ['an administrator sends the effort', { addParams: { reasoning_effort: 'high' } }],
        ['the address is a v1 URL', { baseURL: 'https://test.openai.azure.com/openai/v1' }],
        [
          'a resource has only a v1 URL',
          { azure: undefined, baseURL: 'https://test.services.ai.azure.com/openai/v1' },
        ],
      ])('defaults to the Responses API when %s', (_name, overrides) => {
        expect(configure(overrides).useResponsesApi).toBe(true);
      });

      const dated =
        'https://test-instance.openai.azure.com/openai/deployments/production-deployment';
      it.each([
        ['no effort', { modelOptions: { model: 'gpt-5.6-luna' } }],
        [
          'an unset effort',
          { modelOptions: { model: 'gpt-5.6-luna', reasoning_effort: ReasoningEffort.unset } },
        ],
        [
          'the effort none',
          { modelOptions: { model: 'gpt-5.6-luna', reasoning_effort: ReasoningEffort.none } },
        ],
        ['a dropped effort', { dropParams: ['reasoning_effort'] }],
        ['a disabled format', { reasoningFormat: ReasoningParameterFormat.disabled }],
        ['a useResponsesApi drop', { dropParams: ['useResponsesApi'] }],
        ['a useResponsesApi added as false', { addParams: { useResponsesApi: false } }],
        [
          'a saved useResponsesApi: false',
          {
            modelOptions: {
              model: 'gpt-5.6-luna',
              reasoning_effort: ReasoningEffort.high,
              useResponsesApi: false,
            },
          },
        ],
        ['a gateway', { baseURL: 'https://gateway.internal/openai/v1' }],
        [
          'a dated API version in the address',
          { baseURL: `${dated}?api-version=2025-04-01-preview` },
        ],
        ['Azure Government', { baseURL: 'https://test-instance.openai.azure.us/openai/v1' }],
        ['Azure in China', { baseURL: 'https://test-instance.openai.azure.cn/openai/v1' }],
        [
          'another model',
          { modelOptions: { model: 'gpt-5.4', reasoning_effort: ReasoningEffort.high } },
        ],
      ])('keeps Chat Completions for %s', (_name, overrides) => {
        expect(configure(overrides).useResponsesApi).not.toBe(true);
      });
    });

    it.each(['gpt-5', 'gpt-5-pro', 'gpt-5.4-nano', 'gpt-5.5-preview', 'o3-mini'])(
      'should NOT default to Responses API for %s',
      (model) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          endpoint: EModelEndpoint.openAI,
          modelOptions: {
            model,
            reasoning_effort: ReasoningEffort.high,
          },
        });

        expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
        expect(result.llmConfig.modelKwargs).toHaveProperty(
          'reasoning_effort',
          ReasoningEffort.high,
        );
        expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      },
    );

    /** `gpt-5-chat` does not reason and rejects the parameter. */
    it('should NOT default to Responses API for gpt-5-chat, which takes no effort', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5-chat',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig.modelKwargs?.reasoning_effort).toBeUndefined();
    });

    it('should NOT default to Responses API for non-OpenAI endpoints', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: 'custom',
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
    });

    it('should default to Responses API when reasoning_effort comes from defaultParams', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        defaultParams: {
          reasoning_effort: ReasoningEffort.medium,
        },
        modelOptions: {
          model: 'gpt-5.6-terra',
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({ effort: ReasoningEffort.medium });
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should evaluate the final model when addParams overrides it to GPT-5.6', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-4o',
          reasoning_effort: ReasoningEffort.high,
        },
        addParams: {
          model: 'gpt-5.6-terra',
        },
      });

      expect(result.llmConfig).toHaveProperty('model', 'gpt-5.6-terra');
      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({ effort: ReasoningEffort.high });
    });

    it('should NOT default to Responses API when addParams overrides GPT-5.6 away', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
        addParams: {
          model: 'gpt-4.1',
        },
      });

      expect(result.llmConfig).toHaveProperty('model', 'gpt-4.1');
      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      /** GPT-4.1 takes no effort, so the one saved for GPT-5.6 stays unsent. */
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig.modelKwargs?.reasoning_effort).toBeUndefined();
    });

    it('should still default to Responses API when dropParams removes reasoning_effort', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
        dropParams: ['reasoning_effort'],
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should still default to Responses API when dropParams removes only the reasoning object', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
        dropParams: ['reasoning'],
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should NOT default to Responses API when dropParams removes useResponsesApi', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
        dropParams: ['useResponsesApi'],
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should NOT default to Responses API for OpenRouter-backed OpenAI endpoints', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        useOpenRouter: true,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
    });

    it('should carry reasoning_mode and reasoning_context when defaulting to Responses API', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        modelOptions: {
          model: 'gpt-5.6',
          reasoning_effort: ReasoningEffort.high,
          reasoning_mode: ReasoningMode.pro,
          reasoning_context: ReasoningContext.all_turns,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({
        effort: ReasoningEffort.high,
        mode: ReasoningMode.pro,
        context: ReasoningContext.all_turns,
      });
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
      expect(result.llmConfig).not.toHaveProperty('reasoning_mode');
      expect(result.llmConfig).not.toHaveProperty('reasoning_context');
    });

    it('should NOT default to Responses API for a custom gateway base URL', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        baseURL: 'https://gateway.example.com/v1',
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning_effort', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should default to Responses API for the canonical OpenAI base URL', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        baseURL: 'https://api.openai.com/v1',
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).toHaveProperty('useResponsesApi', true);
      expect(result.llmConfig.reasoning).toEqual({ effort: ReasoningEffort.high });
    });

    it('should NOT default to Responses API when reasoningFormat is disabled', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        endpoint: EModelEndpoint.openAI,
        reasoningFormat: ReasoningParameterFormat.disabled,
        modelOptions: {
          model: 'gpt-5.6-terra',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('useResponsesApi');
      expect(result.llmConfig).not.toHaveProperty('reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('Default and Add Parameters', () => {
    it('should apply default parameters when fields are undefined', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
        },
        defaultParams: {
          temperature: 0.5,
          topP: 0.9,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.5);
      expect(result.llmConfig).toHaveProperty('topP', 0.9);
    });

    it('should NOT override existing values with default parameters', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: 0.8,
        },
        defaultParams: {
          temperature: 0.5,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.8);
    });

    it('should apply addParams and override defaults', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
        },
        defaultParams: {
          temperature: 0.5,
        },
        addParams: {
          temperature: 0.9,
          seed: 42,
        },
      });

      expect(result.llmConfig).toHaveProperty('temperature', 0.9);
      expect(result.llmConfig).toHaveProperty('seed', 42);
    });

    it('should handle unknown params via modelKwargs', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
        },
        addParams: {
          custom_param: 'custom_value',
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('custom_param', 'custom_value');
    });
  });

  describe('Drop Parameters', () => {
    it('should drop specified parameters', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          temperature: 0.7,
          topP: 0.9,
        },
        dropParams: ['temperature'],
      });

      expect(result.llmConfig).not.toHaveProperty('temperature');
      expect(result.llmConfig).toHaveProperty('topP', 0.9);
    });
  });

  describe('OpenRouter Configuration', () => {
    it('should include include_reasoning for OpenRouter when no reasoning_effort set', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'gpt-4',
        },
      });

      expect(result.llmConfig).toHaveProperty('include_reasoning', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
    });

    it('should use reasoning object for OpenRouter when reasoning_effort is set', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-3-sonnet',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
      expect(result.llmConfig).not.toHaveProperty('include_reasoning');
      expect(result.llmConfig).not.toHaveProperty('reasoning_effort');
    });

    it('should map OpenRouter adaptive Claude reasoning effort to enabled reasoning and verbosity', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          reasoning_effort: ReasoningEffort.high,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', ReasoningEffort.high);
      expect(result.llmConfig).not.toHaveProperty('include_reasoning');
    });

    it('should not override explicit OpenRouter verbosity for adaptive Claude models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-opus-4.7',
          verbosity: Verbosity.low,
          reasoning_effort: ReasoningEffort.xhigh,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', Verbosity.low);
    });

    it('should handle OpenRouter adaptive Claude model ids with latest routing prefix', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: '~anthropic/claude-4.7-opus-20260416',
          reasoning_effort: ReasoningEffort.xhigh,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', ReasoningEffort.xhigh);
    });

    it('should map extra-high OpenRouter Claude 4.6 effort to max verbosity', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          reasoning_effort: ReasoningEffort.xhigh,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', 'max');
    });

    it('should map OpenRouter adaptive Claude max effort to max verbosity', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          reasoning_effort: 'max' as ReasoningEffort,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', 'max');
    });

    it('should preserve extra-high OpenRouter verbosity for future adaptive Claude models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-5',
          reasoning_effort: ReasoningEffort.xhigh,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        enabled: true,
      });
      expect(result.llmConfig).toHaveProperty('verbosity', ReasoningEffort.xhigh);
    });

    it('should pass OpenRouter verbosity as a top-level parameter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          verbosity: Verbosity.high,
        },
      });

      expect(result.llmConfig).toHaveProperty('verbosity', Verbosity.high);
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should pass OpenRouter default verbosity as a top-level parameter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: {
          verbosity: Verbosity.high,
        },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });

      expect(result.llmConfig).toHaveProperty('verbosity', Verbosity.high);
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should pass OpenRouter max verbosity as a top-level parameter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        addParams: {
          verbosity: 'max',
        },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });

      expect(result.llmConfig).toHaveProperty('verbosity', 'max');
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should preserve provider-specific OpenRouter verbosity values', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        addParams: {
          verbosity: 'ultra',
        },
        modelOptions: {
          model: 'custom/openrouter-model',
        },
      });

      expect(result.llmConfig).toHaveProperty('verbosity', 'ultra');
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should pass OpenRouter Responses API verbosity under text', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        addParams: {
          verbosity: 'xhigh',
        },
        modelOptions: {
          model: 'anthropic/claude-opus-4.7',
          useResponsesApi: true,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('verbosity');
      expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
        format: { type: 'text' },
        verbosity: 'xhigh',
      });
    });

    it('should pass adaptive OpenRouter Responses API effort verbosity under text', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: '~anthropic/claude-4.7-opus-20260416',
          useResponsesApi: true,
          reasoning_effort: ReasoningEffort.xhigh,
        },
      });

      expect(result.llmConfig).not.toHaveProperty('verbosity');
      expect(result.llmConfig.modelKwargs).toMatchObject({
        reasoning: { enabled: true },
        text: { verbosity: ReasoningEffort.xhigh },
      });
    });

    it('should let OpenRouter added verbosity override model verbosity', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        addParams: {
          verbosity: Verbosity.high,
        },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          verbosity: Verbosity.low,
        },
      });

      expect(result.llmConfig).toHaveProperty('verbosity', Verbosity.high);
      expect(result.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should disable adaptive Claude reasoning when OpenRouter reasoning_effort is none', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-opus-4.7',
          reasoning_effort: ReasoningEffort.none,
        },
      });

      expect(result.llmConfig).toHaveProperty('include_reasoning', false);
      expect(result.llmConfig).not.toHaveProperty('modelKwargs');
    });

    it('should exclude reasoning_summary from OpenRouter reasoning object', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-3-sonnet',
          reasoning_effort: ReasoningEffort.high,
          reasoning_summary: ReasoningSummary.detailed,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
    });

    it('should exclude reasoning_mode and reasoning_context from OpenRouter reasoning object', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-3-sonnet',
          reasoning_effort: ReasoningEffort.high,
          reasoning_mode: ReasoningMode.pro,
          reasoning_context: ReasoningContext.all_turns,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', {
        effort: ReasoningEffort.high,
      });
    });

    it.each([ReasoningEffort.xhigh, ReasoningEffort.minimal, ReasoningEffort.none])(
      'should support OpenRouter effort level: %s',
      (effort) => {
        const result = getOpenAILLMConfig({
          apiKey: 'test-api-key',
          streaming: true,
          useOpenRouter: true,
          modelOptions: {
            model: 'openai/o3-mini',
            reasoning_effort: effort,
          },
        });

        expect(result.llmConfig.modelKwargs).toHaveProperty('reasoning', { effort });
        expect(result.llmConfig).not.toHaveProperty('include_reasoning');
      },
    );

    it('should fall back to include_reasoning when reasoning_effort is unset (empty string)', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-3-sonnet',
          reasoning_effort: ReasoningEffort.unset,
        },
      });

      expect(result.llmConfig).toHaveProperty('include_reasoning', true);
      expect(result.llmConfig).not.toHaveProperty('reasoning');
    });

    it('should pass promptCache only for OpenRouter', () => {
      const openRouterResult = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
          promptCache: true,
        } as Partial<t.OpenAIParameters & { promptCache?: boolean }>,
      });
      const openAIResult = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: false,
        modelOptions: {
          model: 'gpt-4o',
          promptCache: true,
        } as Partial<t.OpenAIParameters & { promptCache?: boolean }>,
      });

      expect(openRouterResult.llmConfig).toHaveProperty('promptCache', true);
      expect(openRouterResult.llmConfig.modelKwargs).toBeUndefined();
      expect(openAIResult.llmConfig).not.toHaveProperty('promptCache');
      expect(openAIResult.llmConfig.modelKwargs).toBeUndefined();
    });

    it('should resolve OpenRouter promptCache default/add/drop params', () => {
      const enabled = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });
      const disabled = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true },
        addParams: { promptCache: false },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });
      const dropped = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true },
        dropParams: ['promptCache'],
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });

      expect(enabled.llmConfig).toHaveProperty('promptCache', true);
      expect(disabled.llmConfig).not.toHaveProperty('promptCache');
      expect(dropped.llmConfig).not.toHaveProperty('promptCache');
    });

    it('should resolve OpenRouter promptCacheTtl default/add/drop params', () => {
      const fromDefault = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true, promptCacheTtl: '1h' },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });
      const overridden = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true, promptCacheTtl: '1h' },
        addParams: { promptCacheTtl: '5m' },
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });
      const dropped = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        defaultParams: { promptCache: true, promptCacheTtl: '1h' },
        dropParams: ['promptCacheTtl'],
        modelOptions: {
          model: 'anthropic/claude-sonnet-4.6',
        },
      });

      expect((fromDefault.llmConfig as Record<string, unknown>).promptCacheTtl).toBe('1h');
      expect((overridden.llmConfig as Record<string, unknown>).promptCacheTtl).toBe('5m');
      /** promptCache stays on, but the TTL is dropped so the SDK applies its default */
      expect(dropped.llmConfig).toHaveProperty('promptCache', true);
      expect((dropped.llmConfig as Record<string, unknown>).promptCacheTtl).toBeUndefined();
    });

    it('should set includeReasoningContent for DeepSeek models via OpenRouter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'deepseek/deepseek-v4-pro',
        },
      });

      expect(result.llmConfig).toHaveProperty('includeReasoningContent', true);
    });

    it('should set includeReasoningContent case-insensitively for OpenRouter DeepSeek models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'DeepSeek/DeepSeek-V4',
        },
      });

      expect(result.llmConfig).toHaveProperty('includeReasoningContent', true);
    });

    it('should set includeReasoningContent for OpenRouter DeepSeek models with the latest-routing `~` prefix', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: '~deepseek/deepseek-v4-pro',
        },
      });

      expect(result.llmConfig).toHaveProperty('includeReasoningContent', true);
    });

    it('should not set includeReasoningContent for non-DeepSeek OpenRouter models', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: true,
        modelOptions: {
          model: 'anthropic/claude-opus-4-7',
        },
      });

      expect(result.llmConfig).not.toHaveProperty('includeReasoningContent');
    });

    it('should set includeReasoningContent for DeepSeek-flavored models outside OpenRouter (custom proxies)', () => {
      const directLike = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: false,
        modelOptions: {
          model: 'deepseek-chat',
        },
      });
      expect(directLike.llmConfig).toHaveProperty('includeReasoningContent', true);

      const customProxy = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: false,
        modelOptions: {
          model: 'deepseek/deepseek-v4-pro',
        },
      });
      expect(customProxy.llmConfig).toHaveProperty('includeReasoningContent', true);
    });

    it('should not set includeReasoningContent for non-DeepSeek models outside OpenRouter', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        useOpenRouter: false,
        modelOptions: {
          model: 'gpt-4',
        },
      });

      expect(result.llmConfig).not.toHaveProperty('includeReasoningContent');
    });
  });

  describe('Verbosity Handling', () => {
    it('should add verbosity to modelKwargs', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          verbosity: Verbosity.high,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('verbosity', Verbosity.high);
    });

    it('should preserve provider-specific verbosity values in modelKwargs', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        defaultParams: {
          verbosity: 'detailed',
        },
        modelOptions: {
          model: 'custom-model',
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('verbosity', 'detailed');
    });

    it('should convert verbosity to text object with Responses API', () => {
      const result = getOpenAILLMConfig({
        apiKey: 'test-api-key',
        streaming: true,
        modelOptions: {
          model: 'gpt-4',
          verbosity: Verbosity.low,
        },
        addParams: {
          useResponsesApi: true,
        },
      });

      expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
        format: { type: 'text' },
        verbosity: Verbosity.low,
      });
      expect(result.llmConfig.modelKwargs).not.toHaveProperty('verbosity');
    });
  });
});

describe('extractDefaultParams', () => {
  it('should extract default values from param definitions', () => {
    const paramDefinitions = [
      { key: 'temperature', default: 0.7 },
      { key: 'maxTokens', default: 4096 },
      { key: 'noDefault' },
    ];

    const result = extractDefaultParams(paramDefinitions);

    expect(result).toEqual({
      temperature: 0.7,
      maxTokens: 4096,
    });
  });

  it('should return undefined for undefined or non-array input', () => {
    expect(extractDefaultParams(undefined)).toBeUndefined();
    expect(extractDefaultParams(null as unknown as undefined)).toBeUndefined();
  });

  it('should handle empty array', () => {
    const result = extractDefaultParams([]);
    expect(result).toEqual({});
  });
});

describe('applyDefaultParams', () => {
  it('should apply defaults only when field is undefined', () => {
    const target: Record<string, unknown> = {
      temperature: 0.8,
      maxTokens: undefined,
    };

    const defaults = {
      temperature: 0.5,
      maxTokens: 4096,
      topP: 0.9,
    };

    applyDefaultParams(target, defaults);

    expect(target).toEqual({
      temperature: 0.8,
      maxTokens: 4096,
      topP: 0.9,
    });
  });
});

describe('Responses text format', () => {
  it('should stamp a plain-text format when useResponsesApi is true and no text is set', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', { format: { type: 'text' } });
  });

  it('should keep verbosity when stamping the text format', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        verbosity: Verbosity.low,
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
      format: { type: 'text' },
      verbosity: Verbosity.low,
    });
  });

  it('should not stamp a text format when response_format is set', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
      },
      addParams: {
        response_format: { type: 'json_object' },
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs?.text).toBeUndefined();
  });

  it('should not stamp a text format when useResponsesApi is false', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-4o',
        useResponsesApi: false,
      },
    });

    expect(result.llmConfig.modelKwargs?.text).toBeUndefined();
  });

  it('should preserve a valid configured text format in modelKwargs for the wire', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
      },
      addParams: {
        text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' } } },
        useResponsesApi: true,
      },
    });

    const expected = {
      format: { type: 'json_schema', name: 'answer', schema: { type: 'object' } },
    };
    expect(result.llmConfig).toMatchObject({ text: expected });
    expect(result.llmConfig.modelKwargs).toHaveProperty('text', expected);
  });

  it('should merge a configured valid text format with verbosity instead of letting modelKwargs clobber it', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        verbosity: Verbosity.low,
        useResponsesApi: true,
      },
      addParams: {
        text: { format: { type: 'json_object' } },
      },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
      format: { type: 'json_object' },
      verbosity: Verbosity.low,
    });
  });

  it('should merge a configured valid text format over a malformed modelKwargs.text', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
        text: { format: { type: 'json_object' } },
      } as Partial<t.OpenAIParameters>,
      inferenceParameters: { text: { format: {} } },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
      format: { type: 'json_object' },
    });
  });

  it('should not stamp a text format when response_format is set in modelKwargs', () => {
    const fromInference = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
      inferenceParameters: {
        response_format: { type: 'json_object' },
      },
    });

    expect(fromInference.llmConfig.modelKwargs?.text).toBeUndefined();

    const fromAddParams = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
      addParams: {
        modelKwargs: { response_format: { type: 'json_object' } },
      },
    });

    expect(fromAddParams.llmConfig.modelKwargs?.text).toBeUndefined();
  });

  it('should remove a malformed modelKwargs.text when response_format is set', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
      },
      inferenceParameters: {
        text: { format: {} },
      },
      addParams: {
        response_format: { type: 'json_object' },
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs?.text).toBeUndefined();
  });

  it('should derive text.format from response_format when verbosity creates modelKwargs.text', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        verbosity: Verbosity.low,
      },
      addParams: {
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'answer',
            schema: { type: 'object' },
            strict: true,
          },
        },
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
      verbosity: Verbosity.low,
      format: {
        type: 'json_schema',
        name: 'answer',
        schema: { type: 'object' },
        strict: true,
      },
    });
  });

  it('should stamp a text format over an empty text value configured on llmConfig', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
      },
      addParams: {
        text: {},
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig.modelKwargs).toHaveProperty('text', { format: { type: 'text' } });
  });

  it('should merge a configured text value without a format when stamping', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
      },
      addParams: {
        text: { verbosity: Verbosity.low },
        useResponsesApi: true,
      },
    });

    expect(result.llmConfig).toMatchObject({ text: { verbosity: Verbosity.low } });
    expect(result.llmConfig.modelKwargs).toHaveProperty('text', {
      format: { type: 'text' },
      verbosity: Verbosity.low,
    });
  });

  it('should not stamp a text format when dropParams contains text', () => {
    const result = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
      dropParams: ['text'],
    });

    expect(result.llmConfig.modelKwargs?.text).toBeUndefined();
  });

  it('should stamp a text format over a malformed format without a type', () => {
    const missingType = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
      inferenceParameters: { text: { format: {} } },
    });

    expect(missingType.llmConfig.modelKwargs).toHaveProperty('text', { format: { type: 'text' } });

    const blankType = getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: {
        model: 'gpt-5.2',
        useResponsesApi: true,
      },
      inferenceParameters: { text: { format: { type: '   ' } } },
    });

    expect(blankType.llmConfig.modelKwargs).toHaveProperty('text', { format: { type: 'text' } });
  });
});

describe('takesReasoningEffort', () => {
  it.each([
    'o1',
    'o3',
    'o3-mini',
    'o4-mini',
    'gpt-5',
    'gpt-5-mini',
    'gpt-5.1',
    'gpt-5.5-pro',
    'gpt-6-sol',
    'gpt-oss-120b',
    'openai/o3',
    'openai/gpt-5.2',
  ])('treats %s as taking a reasoning effort', (model) => {
    expect(takesReasoningEffort(model)).toBe(true);
  });

  it.each([
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4.1',
    'chatgpt-4o-latest',
    'chat-latest',
    'gpt-5-chat-latest',
    'gpt-5.1-chat-latest',
    'gpt-5-search-api',
    'o1-mini',
    'o1-mini-2024-09-12',
    'o1-preview',
    'gpt-3.5-turbo',
    'production-west',
    '',
    undefined,
  ])('treats %s as taking none', (model) => {
    expect(takesReasoningEffort(model)).toBe(false);
  });
});

describe('clearSamplingControls', () => {
  it('clears sampling controls a summary would inherit from the options under it', () => {
    const inherited = {
      temperature: 0.7,
      topP: 0.9,
      include: ['message.output_text.logprobs', 'reasoning.encrypted_content'],
      modelKwargs: { top_logprobs: 2, max_completion_tokens: 100 },
    };
    const cleared = clearSamplingControls({ reasoning: { effort: 'high' } }, inherited);
    const effective = { ...inherited, ...cleared };

    expect(effective.temperature).toBeUndefined();
    expect(effective.topP).toBeUndefined();
    expect(effective.include).toEqual(['reasoning.encrypted_content']);
    expect(effective.modelKwargs).toEqual({ max_completion_tokens: 100 });
    expect(effective).toMatchObject({ reasoning: { effort: 'high' } });
    expect(inherited.modelKwargs).toEqual({ top_logprobs: 2, max_completion_tokens: 100 });
  });
});

describe('getOpenAILLMConfig prompt cache levers', () => {
  const build = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
    getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      modelOptions: { model: 'gpt-5.6' },
      ...overrides,
    }).llmConfig as Record<string, unknown>;

  it('sends the configured retention to first-party OpenAI but not to a gateway', () => {
    expect(build({ promptCacheRetention: '24h' }).promptCacheRetention).toBe('24h');
    expect(
      build({ promptCacheRetention: '24h', baseURL: 'https://gateway.example.com/v1' })
        .promptCacheRetention,
    ).toBeUndefined();
  });

  it('keeps a hand-set prompt_cache_key from being overwritten by the serializer', () => {
    const config = build({ addParams: { prompt_cache_key: 'pinned' } });
    expect(config.promptCacheKey).toBe('pinned');
    expect(config.modelKwargs).not.toHaveProperty('prompt_cache_key');
  });

  it('lets an administrator drop retention in either spelling, and an author not set it', () => {
    expect(
      build({ promptCacheRetention: '24h', dropParams: ['prompt_cache_retention'] })
        .promptCacheRetention,
    ).toBeUndefined();
    expect(
      build({
        modelOptions: { model: 'gpt-5.6', promptCacheRetention: '24h' } as never,
      }).promptCacheRetention,
    ).toBeUndefined();
  });

  it('does not promote a raw cache control past a whole-modelKwargs drop', () => {
    const config = build({
      addParams: { prompt_cache_retention: '24h', prompt_cache_key: 'pinned' },
      dropParams: ['modelKwargs'],
    });
    expect(config.promptCacheRetention).toBeUndefined();
    expect(config.promptCacheKey).toBeUndefined();
  });
});

describe('getOpenAILLMConfig prompt cache key policy', () => {
  const build = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
    getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: EModelEndpoint.openAI,
      promptCacheKeyEnabled: true,
      modelOptions: { model: 'gpt-5.6' },
      ...overrides,
    }).llmConfig as Record<string, unknown>;

  it('allows a synthesized key on first-party OpenAI only', () => {
    expect(build().promptCacheKeyEnabled).toBe(true);
    expect(build({ baseURL: 'https://gateway.example.com/v1' }).promptCacheKeyEnabled).toBe(
      undefined,
    );
  });

  it.each([
    ['the endpoint does not enable the key', { promptCacheKeyEnabled: undefined }],
    ['an administrator pinned a key', { addParams: { prompt_cache_key: 'pinned' } }],
    ['an administrator dropped the key', { dropParams: ['prompt_cache_key'] }],
  ])('leaves the key alone when %s', (_label, overrides) => {
    expect(build(overrides).promptCacheKeyEnabled).toBeUndefined();
  });

  it('does not let an agent author widen the scope to every user', () => {
    const config = build({
      promptCacheScope: 'user',
      modelOptions: { model: 'gpt-5.6', promptCacheScope: 'shared' } as never,
    });
    expect(config.promptCacheScope).toBe('user');
  });
});

describe('getOpenAILLMConfig prompt cache key on xAI', () => {
  const build = (overrides: Partial<Parameters<typeof getOpenAILLMConfig>[0]> = {}) =>
    getOpenAILLMConfig({
      apiKey: 'test-api-key',
      streaming: true,
      endpoint: 'xai',
      baseURL: 'https://api.x.ai/v1',
      promptCacheKeyEnabled: true,
      promptCacheScope: 'user',
      modelOptions: { model: 'grok-4.20-0309-non-reasoning' },
      ...overrides,
    }).llmConfig as Record<string, unknown>;

  it('marks the key for synthesis on api.x.ai when the endpoint opts in', () => {
    const config = build();
    expect(config.promptCacheKeyEnabled).toBe(true);
    expect(config.promptCacheScope).toBe('user');
  });

  it('leaves the default configuration untouched', () => {
    expect(build({ promptCacheKeyEnabled: undefined }).promptCacheKeyEnabled).toBeUndefined();
  });

  it.each([
    ['a gateway in front of xAI', { baseURL: 'https://gateway.example.com/v1' }],
    ['OpenRouter', { baseURL: 'https://openrouter.ai/api/v1', useOpenRouter: true }],
    ['a lookalike host', { baseURL: 'https://api.x.ai.evil.example/v1' }],
  ])('never marks the key for %s', (_label, overrides) => {
    const config = build(overrides as Partial<Parameters<typeof getOpenAILLMConfig>[0]>);
    expect(config.promptCacheKeyEnabled).toBeUndefined();
    expect(config.promptCacheKey).toBeUndefined();
  });

  it('moves an administrator-pinned key onto the constructor field on api.x.ai only', () => {
    const addParams = { prompt_cache_key: 'pinned' };
    expect(build({ addParams }).promptCacheKey).toBe('pinned');
    expect(build({ addParams, baseURL: 'https://gateway.example.com/v1' }).promptCacheKey).toBe(
      undefined,
    );
  });

  it.each(['prompt_cache_key', 'promptCacheKey'])('honors a %s drop over a pinned key', (drop) => {
    const config = build({
      addParams: { prompt_cache_key: 'pinned' },
      dropParams: [drop],
      promptCacheRetention: '24h',
    });
    expect(config.promptCacheKey).toBeUndefined();
    expect(config.promptCacheKeyEnabled).toBeUndefined();
    expect(config).not.toHaveProperty('modelKwargs.prompt_cache_key');
    expect(config.promptCacheRetention).toBeUndefined();
  });
});
