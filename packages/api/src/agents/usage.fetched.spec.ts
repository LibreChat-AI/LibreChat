import mongoose from 'mongoose';
import { createTxMethods } from '@librechat/data-schemas';
import type { EModelEndpoint } from 'librechat-data-provider';
import type { UsageMetadata } from '../stream/interfaces/IJobStore';
import type { EndpointTokenConfig } from '~/types';
import {
  processModelData,
  matchModelName,
  getModelMaxTokens,
  findMatchingPattern,
} from '~/utils/tokens';
import { createApplicationBillingQuote } from './responses/accounting';
import { toBillingTokenConfig } from '~/endpoints/custom/initialize';
import { computeUsageCostUSD, recordCollectedUsage } from './usage';
import { buildTokenConfigMap } from '~/endpoints/pricing';

const pricing = createTxMethods(mongoose, {
  matchModelName: (name, endpoint) => matchModelName(name, endpoint as EModelEndpoint),
  findMatchingPattern: (name, values) => findMatchingPattern(name, values) ?? undefined,
});

const model = 'anthropic/claude-sonnet-4.5';

const usage: UsageMetadata = {
  model,
  provider: 'openrouter',
  input_tokens: 100_000,
  output_tokens: 1_000,
  input_token_details: { cache_read: 90_000, cache_creation: 5_000 },
};

const fetched = (cache: Record<string, string>, base = '0.000003'): EndpointTokenConfig =>
  processModelData({
    data: [
      {
        id: model,
        context_length: 200_000,
        pricing: { prompt: base, completion: base === '0' ? '0' : '0.000015', ...cache },
      },
    ],
  });

/** Credits debited from the balance for one call priced with `endpointTokenConfig`. */
async function debit(endpointTokenConfig: EndpointTokenConfig, call = usage): Promise<number> {
  const updateBalance = jest.fn().mockResolvedValue({});
  await recordCollectedUsage(
    {
      pricing,
      bulkWriteOps: { insertMany: jest.fn().mockResolvedValue(undefined), updateBalance },
      spendTokens: jest.fn(),
      spendStructuredTokens: jest.fn(),
    },
    {
      user: 'user',
      conversationId: 'conversation',
      balance: { enabled: true },
      collectedUsage: [call],
      endpointTokenConfig,
    },
  );
  return -updateBalance.mock.calls[0][0].incrementValue;
}

describe('billing cached tokens with a fetched price list', () => {
  const listed = {
    input_cache_read: '0.0000003',
    input_cache_write: '0.00000375',
    input_cache_write_1h: '0.000006',
  };

  it('charges, reports and advertises cache reads and writes at the listed prices', async () => {
    const config = fetched(listed);

    expect(await debit(config)).toBeCloseTo(15_000 + 27_000 + 18_750 + 15_000);
    expect(computeUsageCostUSD(usage, pricing, config)).toBeCloseTo(0.07575);
    const map = buildTokenConfigMap(
      {
        modelsConfig: { OpenRouter: [model] },
        endpointTokenConfigs: { OpenRouter: config },
        includePricing: true,
      },
      pricing,
    );
    expect(map.OpenRouter[model].cacheRead).toBeCloseTo(0.3);
    expect(map.OpenRouter[model].cacheWrite).toBeCloseTo(3.75);
  });

  it('charges a 1-hour write at its own listed price', async () => {
    const call: UsageMetadata = {
      ...usage,
      input_token_details: {
        cache_read: 90_000,
        cache_creation: 5_000,
        cache_creation_1h: 5_000,
      },
    };
    const config = fetched({ ...listed, input_cache_write_1h: '0.000009' });

    expect(await debit(config, call)).toBeCloseTo(15_000 + 27_000 + 45_000 + 15_000);
  });

  it.each(['0', '-1', 'n/a', ''])(
    'charges at the input price when the listed cache price is %p',
    async (price) => {
      const config = fetched({ input_cache_read: price, input_cache_write: price });

      expect(await debit(config)).toBeCloseTo(300_000 + 15_000);
    },
  );

  it('prices reads and writes independently of each other', async () => {
    expect(await debit(fetched({ input_cache_read: '0.0000003' }))).toBeCloseTo(
      15_000 + 27_000 + 15_000 + 15_000,
    );
    expect(await debit(fetched({ input_cache_write: '0.00000375' }))).toBeCloseTo(
      15_000 + 270_000 + 18_750 + 15_000,
    );
  });

  it('keeps a free model free', async () => {
    expect(await debit(fetched({ input_cache_read: '0' }, '0'))).toBeCloseTo(0);
  });
});

describe('billing with a fetched price list that states no usable price', () => {
  const list = (id: string, prompt: unknown, completion: unknown) =>
    processModelData({
      data: [
        { id, context_length: 123_000, pricing: { prompt, completion } as never },
        {
          id: 'vendor/priced',
          context_length: 8_000,
          pricing: { prompt: '0.000001', completion: '0.000002' },
        },
      ],
    });

  const advertised = (id: string, config: EndpointTokenConfig) =>
    buildTokenConfigMap(
      {
        modelsConfig: { OpenRouter: [id] },
        endpointTokenConfigs: { OpenRouter: config },
        includePricing: true,
      },
      pricing,
    ).OpenRouter[id];

  it.each(['-1', '', 'n/a', 'Infinity', null])(
    'bills and advertises a model listed at %p like one the list does not have',
    async (price) => {
      const config = list(model, price, price);

      expect(await debit(config)).toBeCloseTo(await debit({}));
      expect(computeUsageCostUSD(usage, pricing, config)).toBeCloseTo(0.07575);
      expect(advertised(model, config)).toEqual({ ...advertised(model, {}), context: 123_000 });
      expect(getModelMaxTokens(model, 'custom' as EModelEndpoint, config)).toBe(123_000);
      expect(config['vendor/priced']).toMatchObject({ prompt: 1, completion: 2 });
    },
  );

  it('charges a router model with no standard rate at the default rate', async () => {
    const id = 'openrouter/auto-beta';
    const call: UsageMetadata = { ...usage, model: id };

    expect(await debit(list(id, '-1', '-1'), call)).toBeCloseTo(101_000 * 6);
  });

  it('replaces only the price that is unusable', async () => {
    expect(await debit(list(model, '-1', '0.00002'))).toBeCloseTo(
      15_000 + 27_000 + 18_750 + 20_000,
    );
    expect(await debit(list(model, '0.000001', '-1'))).toBeCloseTo(100_000 + 15_000);
    expect(advertised(model, list(model, '-1', '0.00002'))).toMatchObject({
      prompt: 3,
      completion: 20,
    });
  });

  it('keeps a listed cache price when the input price is unusable', async () => {
    const config = fetched({ input_cache_read: '0.000001' }, '-1');

    expect(await debit(config)).toBeCloseTo(15_000 + 90_000 + 18_750 + 15_000);
  });

  it('quotes a response whose entry lacks a price at the standard rate', () => {
    const quote = createApplicationBillingQuote({
      pricing,
      getValueKey: pricing.getValueKey,
      resolveEndpointTokenConfig: () => list(model, '-1', '-1'),
    });

    expect(Number(quote(usage)?.amount)).toBeCloseTo(0.07575);
  });
});

describe('billing a routing variant of a listed model', () => {
  /** A model the standard tables do not know, so a missed list entry shows. */
  const id = 'vendor/newcomer';
  const config = () =>
    processModelData({
      data: [
        {
          id,
          context_length: 200_000,
          pricing: { prompt: '0.000002', completion: '0.000004', input_cache_read: '0.0000002' },
        },
      ],
    });
  const call = (name: string): UsageMetadata => ({
    ...usage,
    model: name,
    input_token_details: { cache_read: 90_000 },
  });
  const listed = 20_000 + 18_000 + 4_000;

  it.each([':nitro', ':floor', ':exacto', ':online', ':online:nitro'])(
    'charges, reports and advertises %s at the listed prices of the model',
    async (suffix) => {
      const name = `${id}${suffix}`;

      expect(await debit(config(), call(name))).toBeCloseTo(listed);
      expect(computeUsageCostUSD(call(name), pricing, config())).toBeCloseTo(listed / 1e6);
      const map = buildTokenConfigMap(
        {
          modelsConfig: { OpenRouter: [name] },
          endpointTokenConfigs: { OpenRouter: config() },
          includePricing: true,
        },
        pricing,
      );
      expect(map.OpenRouter[name]).toMatchObject({ prompt: 2, completion: 4 });
      expect(map.OpenRouter[name].cacheRead).toBeCloseTo(0.2);
    },
  );

  it('keeps a wildcard or an entry for the variant itself ahead of the model', async () => {
    const priced = { prompt: 2, completion: 4, context: 200_000 };
    const wildcard = { [id]: priced, '*': { ...priced, prompt: 1, completion: 1 } };
    const own = { [id]: priced, [`${id}:nitro`]: { ...priced, prompt: 3 } };

    expect(await debit(wildcard, call(`${id}:nitro`))).toBeCloseTo(100_000 + 1_000);
    expect(await debit(own, call(`${id}:nitro`))).toBeCloseTo(300_000 + 4_000);
  });

  it('leaves the prices an admin wrote to the names they are written for', async () => {
    const admin = toBillingTokenConfig({ [id]: { prompt: 2, completion: 4, context: 200_000 } });

    expect(await debit(admin, call(`${id}:nitro`))).toBeCloseTo(101_000 * 6);
  });

  it('does not take a tag of another kind for a routing variant', async () => {
    expect(await debit(config(), call(`${id}:free`))).toBeCloseTo(101_000 * 6);
  });
});

describe('billing long input with a fetched price list', () => {
  const id = 'openai/gpt-6-astra';
  const list = (overrides: unknown) =>
    processModelData({
      data: [
        {
          id,
          context_length: 1_050_000,
          pricing: {
            prompt: '0.000002',
            completion: '0.00001',
            input_cache_read: '0.0000001',
            input_cache_write: '0.0000025',
            overrides,
          } as never,
        },
      ],
    });
  const tier = {
    min_prompt_tokens: 272_000,
    prompt: '0.000004',
    completion: '0.000015',
    input_cache_read: '0.0000002',
    input_cache_write: '0.000005',
  };
  const call = (input: number): UsageMetadata => ({
    model: id,
    provider: 'openrouter',
    input_tokens: input,
    output_tokens: 1_000,
    input_token_details: { cache_read: 200_000, cache_creation: 50_000 },
  });
  /** 50,000 (or 22,000) uncached, 200,000 read, 50,000 written and 1,000 out. */
  const long = 50_000 * 4 + 200_000 * 0.2 + 50_000 * 5 + 1_000 * 15;

  it('charges and reports a prompt above the tier at its prices', async () => {
    expect(await debit(list([tier]), call(300_000))).toBeCloseTo(long);
    expect(computeUsageCostUSD(call(300_000), pricing, list([tier]))).toBeCloseTo(long / 1e6);
  });

  it('keeps the listed prices up to the tier', async () => {
    expect(await debit(list([tier]), call(272_000))).toBeCloseTo(
      22_000 * 2 + 200_000 * 0.1 + 50_000 * 2.5 + 1_000 * 10,
    );
  });

  it('charges the highest tier the prompt is above, over the listed prices', async () => {
    const tiers = [
      { min_prompt_tokens: 32_000, prompt: '0.000003', input_cache_write: '0.000009' },
      { min_prompt_tokens: 272_000, prompt: '0.000004' },
    ];

    expect(await debit(list(tiers), call(300_000))).toBeCloseTo(
      50_000 * 4 + 200_000 * 0.1 + 50_000 * 2.5 + 1_000 * 10,
    );
  });

  it.each([
    ['a time window', [{ utc_start: 1630, utc_end: 30, prompt: '0.00001' }]],
    ['a tier bound to a time window', [{ ...tier, utc_start: 1630, utc_end: 30 }]],
    ['a malformed tier', [{ ...tier, min_prompt_tokens: 'many' }]],
    ['a malformed list', 'none'],
  ])('keeps the listed prices for %s', async (_name, overrides) => {
    expect(await debit(list(overrides), call(300_000))).toBeCloseTo(
      50_000 * 2 + 200_000 * 0.1 + 50_000 * 2.5 + 1_000 * 10,
    );
  });

  it('charges a call without cache usage at the tier', async () => {
    const plain: UsageMetadata = {
      model: id,
      provider: 'openrouter',
      input_tokens: 300_000,
      output_tokens: 1_000,
    };
    const spendTokens = jest.fn();
    const insertMany = jest.fn().mockResolvedValue(undefined);

    await recordCollectedUsage(
      {
        pricing,
        bulkWriteOps: { insertMany, updateBalance: jest.fn() },
        spendTokens,
        spendStructuredTokens: jest.fn(),
      },
      {
        user: 'user',
        conversationId: 'conversation',
        context: 'title',
        collectedUsage: [plain],
        endpointTokenConfig: list([tier]),
      },
    );

    expect(insertMany.mock.calls[0][0]).toMatchObject([
      { tokenType: 'prompt', rate: 4, tokenValue: -1_200_000 },
      { tokenType: 'completion', rate: 15, tokenValue: -15_000 },
    ]);
  });
});
