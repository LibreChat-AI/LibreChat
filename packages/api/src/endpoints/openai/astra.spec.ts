import { HumanMessage } from '@librechat/agents/langchain';
import { Providers, initializeModel } from '@librechat/agents';
import { EModelEndpoint, ReasoningEffort, ReasoningMode } from 'librechat-data-provider';
import type { OpenAIConfiguration } from '~/types';
import { getOpenAIConfig } from './config';

/**
 * https://developers.openai.com/api/docs/guides/latest-model/gpt-6.2-astra.md (unsupported parameters)
 * https://developers.openai.com/api/docs/guides/latest-model/gpt-6.3-astra.md (same settings, no Pro mode)
 */
const models = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.3-astra-healthcare'];
const sampling = { temperature: 0.7, top_p: 0.9, logprobs: true, top_logprobs: 3 };

type Options = NonNullable<Parameters<typeof getOpenAIConfig>[1]>;

async function send(options: Options, endpoint = EModelEndpoint.openAI) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const fetch: NonNullable<NonNullable<OpenAIConfiguration>['fetch']> = async (url, init) => {
    sent.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
    return Response.json({
      id: 'resp_test',
      object: 'response',
      status: 'completed',
      output: [],
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  };
  const { llmConfig, configOptions } = getOpenAIConfig(
    'test-key',
    { streaming: false, ...options },
    endpoint,
  );
  const llm = initializeModel({
    provider: Providers.OPENAI,
    clientOptions: {
      ...llmConfig,
      verbosity: undefined,
      configuration: { ...configOptions, fetch },
    },
  });
  await llm.invoke([new HumanMessage('Hello')]);
  expect(sent).toHaveLength(1);
  return sent[0];
}

describe.each(models)('%s requests', (model) => {
  it.each([ReasoningEffort.none, ReasoningEffort.minimal])(
    'replaces effort %s and drops sampling controls on both APIs',
    async (effort) => {
      for (const useResponsesApi of [undefined, true, false]) {
        const { path, body } = await send({
          modelOptions: {
            model,
            useResponsesApi,
            reasoning_effort: effort,
            temperature: 0.7,
            top_p: 0.9,
          },
          addParams: { ...sampling },
        });
        const responses = useResponsesApi !== false;
        expect(path).toContain(responses ? '/responses' : '/chat/completions');
        expect(body).toHaveProperty(responses ? 'reasoning.effort' : 'reasoning_effort', 'low');
        for (const key of Object.keys(sampling)) expect(body).not.toHaveProperty(key);
      }
    },
  );

  it('keeps a supported effort and leaves an unset one to the provider', async () => {
    const max = await send({ modelOptions: { model, reasoning_effort: ReasoningEffort.max } });
    expect(max.body).toHaveProperty('reasoning.effort', 'max');
    const unset = await send({ modelOptions: { model, temperature: 0.7 } });
    expect(unset.body).not.toHaveProperty('reasoning.effort');
    expect(unset.body).not.toHaveProperty('temperature');
  });

  it('sends Pro mode only where it is supported', async () => {
    const { body } = await send({
      modelOptions: {
        model,
        reasoning_mode: ReasoningMode.pro,
        reasoning_effort: ReasoningEffort.high,
      },
    });
    expect(body).toHaveProperty('reasoning.effort', 'high');
    if (model === 'gpt-6.2-astra') expect(body).toHaveProperty('reasoning.mode', 'pro');
    else expect(body).not.toHaveProperty('reasoning.mode');
  });

  it('leaves gateway requests alone', () => {
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      {
        streaming: false,
        reverseProxyUrl: 'https://gateway.example/v1',
        modelOptions: { model, temperature: 0.7, reasoning_effort: ReasoningEffort.none },
      },
      EModelEndpoint.openAI,
    );
    expect(llmConfig).toMatchObject({ temperature: 0.7 });
    expect(JSON.stringify(llmConfig)).toContain('"none"');
  });
});

it('keeps earlier Astra request options for the SDK to shape', () => {
  const { llmConfig } = getOpenAIConfig(
    'test-key',
    {
      streaming: false,
      modelOptions: {
        model: 'gpt-6-astra',
        temperature: 0.7,
        reasoning_effort: ReasoningEffort.none,
      },
    },
    EModelEndpoint.openAI,
  );
  expect(llmConfig).toMatchObject({ temperature: 0.7, reasoning: { effort: 'none' } });
});
