import { bedrockInputParser, bedrockOutputParser, EModelEndpoint } from 'librechat-data-provider';
import {
  pickReportedSettings,
  readResponseSettings,
  restoreReportedSettings,
  DEFAULT_RESPONSE_SETTINGS,
} from './settings';
import { getOpenAIConfig } from '~/endpoints/openai/config';
import { getLLMConfig } from '~/endpoints/anthropic/llm';
import { getGoogleConfig } from '~/endpoints/google/llm';

const openAI = (modelOptions: object, endpoint: string = EModelEndpoint.openAI) =>
  getOpenAIConfig('key', { modelOptions }, endpoint).llmConfig;
const claude = (modelOptions: object) => getLLMConfig('key', { modelOptions }).llmConfig;
const gemini = (modelOptions: object) =>
  getGoogleConfig({ GOOGLE_API_KEY: 'key' }, { modelOptions }).llmConfig;
const bedrock = (options: object) => bedrockOutputParser(bedrockInputParser.parse(options));

describe('the reasoning effort that a response reports', () => {
  it.each([
    ['OpenAI', openAI({ model: 'gpt-5', reasoning_effort: 'high' }), 'high'],
    [
      'OpenAI by its Responses API',
      openAI({ model: 'gpt-5', reasoning_effort: 'minimal', useResponsesApi: true }),
      'minimal',
    ],
    ['a custom endpoint', openAI({ model: 'some-model', reasoning_effort: 'low' }, 'Mine'), 'low'],
    ['Anthropic', claude({ model: 'claude-opus-4-6', effort: 'max' }), 'max'],
    ['Google', gemini({ model: 'gemini-3-pro', thinkingLevel: 'low' }), 'low'],
    [
      'Bedrock',
      bedrock({ model: 'anthropic.claude-opus-4-6-v1', effort: 'medium', region: 'us-east-1' }),
      'medium',
    ],
    [
      'another model on Bedrock',
      bedrock({ model: 'openai.gpt-oss-120b-1:0', reasoning_effort: 'high', region: 'us-east-1' }),
      'high',
    ],
  ])('is read from the parameters of %s', (_, parameters, effort) => {
    expect(readResponseSettings(parameters).reasoning).toEqual({ effort });
  });

  it.each([
    ['none is set', openAI({ model: 'gpt-5' })],
    ['the model takes none', openAI({ model: 'gpt-4o-mini', reasoning_effort: 'high' })],
    ['there are no parameters', undefined],
  ])('is null when %s', (_, parameters) => {
    expect(readResponseSettings(parameters).reasoning).toBeNull();
  });
});

describe('the settings of a stored answer', () => {
  it('are the same when it is read again', () => {
    const settings = readResponseSettings({
      temperature: 0,
      topP: 0.5,
      maxTokens: 500,
      reasoning_effort: 'high',
    });
    const kept = pickReportedSettings(settings);
    expect(kept).toEqual({
      temperature: 0,
      top_p: 0.5,
      max_output_tokens: 500,
      reasoning: { effort: 'high' },
    });
    expect(restoreReportedSettings(JSON.parse(JSON.stringify(kept)))).toEqual(settings);
  });

  it('take no room when they are the defaults', () => {
    expect(pickReportedSettings(DEFAULT_RESPONSE_SETTINGS)).toBeUndefined();
  });

  it.each([undefined, null, 'text', { temperature: 'hot' }])(
    'are the defaults for an answer that holds %p',
    (kept) => {
      expect(restoreReportedSettings(kept)).toEqual(DEFAULT_RESPONSE_SETTINGS);
    },
  );
});
