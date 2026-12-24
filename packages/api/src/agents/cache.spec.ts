import { EModelEndpoint } from 'librechat-data-provider';
import { Providers, initializeModel } from '@librechat/agents';
import { AIMessage } from '@librechat/agents/langchain/messages';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { OpenAIConfiguration } from '~/types';
import { getModelEndUsage, recordCollectedUsage, computeUsageCostUSD } from './usage';
import { createTxMethods } from '../../../data-schemas/src/methods/tx';
import { matchModelName, findMatchingPattern } from '~/utils/tokens';
import { getOpenAILLMConfig } from '~/endpoints/openai/llm';

/** A streamed call also estimates its tokens and downloads the tokenizer for that, retrying for
 *  longer than a test may take. Without one the estimate is approximate; no case here reads it. */
jest.mock('@langchain/core/utils/tiktoken', () => ({
  ...jest.requireActual('@langchain/core/utils/tiktoken'),
  encodingForModel: () => Promise.reject(new Error('No tokenizer in this spec')),
}));

const model = 'gpt-6-cyber';
const pricing = createTxMethods({} as typeof import('mongoose'), {
  matchModelName: (name) => matchModelName(name),
  findMatchingPattern: (name, values) => findMatchingPattern(name, values) ?? undefined,
});

async function getSDKUsage(
  streaming: boolean,
  input: number,
  write: number,
  twelveHour: number,
  read = 0,
  name = model,
) {
  const response = {
    id: 'resp_cache',
    object: 'response',
    status: 'completed',
    model: name,
    output: [],
    usage: {
      input_tokens: input,
      output_tokens: 0,
      total_tokens: input,
      input_tokens_details: {
        cached_tokens: read,
        cache_write_tokens: write,
        cache_write_tokens_details: {
          ttl_30m_tokens: write - twelveHour,
          ttl_12h_tokens: twelveHour,
        },
      },
    },
  };
  const fetch: NonNullable<NonNullable<OpenAIConfiguration>['fetch']> = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.prompt_cache_options.ttl).toBe('12h');
    expect(body.stream).toBe(streaming);
    if (!streaming) return Response.json(response);
    return new Response(
      [
        { type: 'response.created', response: { ...response, status: 'in_progress' } },
        { type: 'response.completed', response },
      ]
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(''),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  };
  const { llmConfig } = getOpenAILLMConfig({
    endpoint: EModelEndpoint.openAI,
    apiKey: 'test-key',
    streaming,
    modelOptions: { model: name, useResponsesApi: true },
    addParams: { prompt_cache_options: { ttl: '12h' } },
  });
  const llm = initializeModel({
    provider: Providers.OPENAI,
    clientOptions: {
      model: name,
      apiKey: 'test-key',
      streaming,
      useResponsesApi: llmConfig.useResponsesApi,
      modelKwargs: llmConfig.modelKwargs,
      configuration: { fetch },
    },
  });
  const collected: UsageMetadata[] = [];
  const output = await llm.invoke('Verify the patch.', {
    callbacks: [
      {
        handleLLMEnd(result) {
          for (const generations of result.generations) {
            for (const generation of generations) {
              if ('message' in generation && generation.message instanceof AIMessage) {
                const usage = getModelEndUsage(
                  generation.message as Parameters<typeof getModelEndUsage>[0],
                );
                if (usage) collected.push(usage);
              }
            }
          }
        },
      },
    ],
  });
  expect(collected).toHaveLength(1);
  const usage = collected[0];
  expect(usage).toEqual(getModelEndUsage(output));
  expect(usage?.input_token_details?.cache_creation).toBe(write);
  expect(output.usage_metadata?.input_token_details).toMatchObject({
    cache_creation: write,
    cache_creation_12h: twelveHour,
  });
  expect(usage.input_token_details?.cache_creation_12h).toBe(twelveHour);
  return { ...usage, model: name, provider: Providers.OPENAI };
}

describe.each([false, true])('SDK cache accounting (streaming=%s)', (streaming) => {
  it.each([
    { input: 10000, write: 10000, twelveHour: 10000, read: 0, debit: 500000 },
    { input: 12000, write: 7000, twelveHour: 4000, read: 4000, debit: 303000 },
    { input: 272000, write: 7000, twelveHour: 4000, read: 4000, debit: 5503000 },
    { input: 272001, write: 7000, twelveHour: 4000, read: 4000, debit: 11006040 },
    { input: 10000, write: 10000, twelveHour: 0, read: 0, debit: 250000 },
  ])(
    'bills SDK-reported 12-hour writes once: %j',
    async ({ input, write, twelveHour, read, debit }) => {
      const usage = await getSDKUsage(streaming, input, write, twelveHour, read);
      const spendStructuredTokens = jest.fn().mockResolvedValue(undefined);
      const insertMany = jest.fn().mockResolvedValue(undefined);
      const updateBalance = jest.fn().mockResolvedValue(undefined);
      const deps = { spendTokens: jest.fn(), spendStructuredTokens };
      const params = {
        user: 'cache-user',
        conversationId: 'cache-conversation',
        model,
        balance: { enabled: true },
        collectedUsage: [usage],
      };

      await recordCollectedUsage(deps, params);
      expect(spendStructuredTokens).toHaveBeenCalledWith(expect.objectContaining({ model }), {
        promptTokens: {
          input: input - write - read,
          write,
          read,
          ...(twelveHour > 0 && { write12h: twelveHour }),
        },
        completionTokens: 0,
      });
      await recordCollectedUsage(
        { ...deps, pricing, bulkWriteOps: { insertMany, updateBalance } },
        params,
      );
      expect(insertMany).toHaveBeenCalledTimes(1);
      expect(insertMany).toHaveBeenCalledWith([
        expect.objectContaining({ rawAmount: -input, writeTokens: -write, tokenValue: -debit }),
        expect.objectContaining({ tokenType: 'completion', rawAmount: 0 }),
      ]);
      expect(updateBalance).toHaveBeenCalledTimes(1);
      expect(updateBalance).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'cache-user', incrementValue: -debit }),
      );
      expect(computeUsageCostUSD(usage, pricing)).toBe(debit / 1e6);
      if (input > 272000) {
        expect(
          pricing.getCacheMultiplier({ model, cacheType: 'write12h', inputTokenCount: input }),
        ).toBe(100);
        expect(insertMany.mock.calls[0][0][0].rateDetail.write12h).toBe(100);
      }
    },
  );
});

/** https://developers.openai.com/api/docs/pricing */
it.each([
  { input: 10000, write: 10000, twelveHour: 0, read: 0, usd: 0.1 },
  { input: 10000, write: 10000, twelveHour: 10000, read: 0, usd: 0.2 },
  { input: 12000, write: 7000, twelveHour: 4000, read: 4000, usd: 0.1196 },
  { input: 272001, write: 7000, twelveHour: 4000, read: 4000, usd: 4.399216 },
])('bills Astra writes at the rate for their lifetime: %j', async (row) => {
  for (const name of ['gpt-6.3-astra', 'gpt-6.2-astra']) {
    const usage = await getSDKUsage(false, row.input, row.write, row.twelveHour, row.read, name);
    expect(computeUsageCostUSD(usage, pricing)).toBeCloseTo(row.usd, 10);
  }
});

/** https://developers.openai.com/api/docs/pricing */
it.each([
  ['gpt-5.6', 0.0625, 0.125],
  ['gpt-5.6-terra', 0.025, 0.05],
  ['gpt-6-astra', 0.125, 0.25],
  ['gpt-6.1-sol', 0.025, 0.05],
  ['gpt-6.1-terra', 0.0125, 0.025],
])('bills 10K reported %s writes at $%f for 30 minutes and $%f for 12 hours', async (...row) => {
  const [name, short, long] = row;
  const halfHour = await getSDKUsage(false, 10000, 10000, 0, 0, name);
  const halfDay = await getSDKUsage(false, 10000, 10000, 10000, 0, name);
  expect(computeUsageCostUSD(halfHour, pricing)).toBeCloseTo(short, 10);
  expect(computeUsageCostUSD(halfDay, pricing)).toBeCloseTo(long, 10);
});

it.each([-1, 0, 20000])('bounds the 12-hour subset to aggregate writes: %i', (twelveHour) => {
  const usage = getModelEndUsage({
    usage_metadata: { input_tokens: 10000, input_token_details: { cache_creation: 10000 } },
    response_metadata: {
      usage: {
        input_tokens_details: { cache_write_tokens_details: { ttl_12h_tokens: twelveHour } },
      },
    },
  });
  expect(computeUsageCostUSD({ ...usage, model, provider: Providers.OPENAI }, pricing)).toBe(
    twelveHour > 0 ? 0.5 : 0.25,
  );
});

it('keeps Anthropic 5-minute and 1-hour writes as disjoint shares of aggregate writes', () => {
  const usage = getModelEndUsage({
    usage_metadata: { input_tokens: 3000, input_token_details: { cache_creation: 3000 } },
    response_metadata: {
      usage: {
        cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
      },
    },
  });
  expect(
    computeUsageCostUSD(
      { ...usage, model: 'claude-sonnet-4-5', provider: Providers.ANTHROPIC },
      pricing,
    ),
  ).toBeCloseTo((1000 * 3.75 + 2000 * 6) / 1e6);
});

it('preserves legacy OpenAI usage without a cache-write TTL breakdown', () => {
  const usage_metadata: UsageMetadata = {
    input_tokens: 1000,
    provider: Providers.OPENAI,
    model: 'gpt-4o',
  };
  expect(getModelEndUsage({ usage_metadata })).toBe(usage_metadata);
  expect(computeUsageCostUSD(usage_metadata, pricing)).toBe(0.0025);
});

it('preserves SDK-normalized twelve-hour usage without raw response metadata', () => {
  const usage_metadata: UsageMetadata = {
    input_tokens: 10000,
    input_token_details: { cache_creation: 10000, cache_creation_12h: 10000 },
    model,
    provider: Providers.OPENAI,
  };
  expect(getModelEndUsage({ usage_metadata })).toBe(usage_metadata);
  expect(computeUsageCostUSD(usage_metadata, pricing)).toBe(0.5);
});

it.each([
  { provider: Providers.OPENAI, options: { apiKey: 'test-key' } },
  {
    provider: Providers.AZURE,
    options: {
      azureOpenAIApiKey: 'test-key',
      azureOpenAIApiInstanceName: 'instance',
      azureOpenAIApiDeploymentName: 'deployment',
      azureOpenAIApiVersion: '2025-04-01-preview',
    },
  },
])('bills the cache writes of a streamed $provider Chat Completions response', async (host) => {
  const chunk = { id: 'chatcmpl_cache', object: 'chat.completion.chunk', created: 1, model };
  const events = [
    { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    {
      ...chunk,
      choices: [],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 },
      },
    },
  ];
  const fetch: NonNullable<NonNullable<OpenAIConfiguration>['fetch']> = async () =>
    new Response(
      [...events.map((event) => JSON.stringify(event)), '[DONE]']
        .map((data) => `data: ${data}\n\n`)
        .join(''),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  const llm = initializeModel({
    provider: host.provider,
    clientOptions: { model, ...host.options, streaming: true, configuration: { fetch } },
  });
  const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));

  const usage = getModelEndUsage(await llm.invoke('Verify the patch.'));
  expect(network).not.toHaveBeenCalled();
  network.mockRestore();
  expect(usage?.input_token_details).toMatchObject({ cache_read: 600, cache_creation: 300 });

  const insertMany = jest.fn().mockResolvedValue(undefined);
  await recordCollectedUsage(
    {
      spendTokens: jest.fn(),
      spendStructuredTokens: jest.fn(),
      pricing,
      bulkWriteOps: { insertMany, updateBalance: jest.fn().mockResolvedValue(undefined) },
    },
    {
      user: 'cache-user',
      conversationId: 'cache-conversation',
      model,
      balance: { enabled: true },
      collectedUsage: [{ ...usage, model, provider: host.provider }],
    },
  );
  expect(insertMany).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({
        tokenType: 'prompt',
        rawAmount: -1000,
        readTokens: -600,
        writeTokens: -300,
      }),
    ]),
  );
});
