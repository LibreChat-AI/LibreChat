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
