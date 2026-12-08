import mongoose from 'mongoose';
import { createTxMethods } from '@librechat/data-schemas';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { AccountingQuote } from './accounting';
import type { PricingFns } from '../transactions';
import {
  buildCollectedResponseAccounting,
  combineResponseAccounting,
  captureResponseAccountingUsage,
  buildPersistedResponseAccounting,
  createApplicationBillingQuote,
  createResponseAccountingCollector,
} from './accounting';
import { toFreeTokenConfig } from '~/endpoints/custom/initialize';
import { matchModelName, findMatchingPattern } from '~/utils';
import { computeUsageCostUSD } from '../usage';

const usage: UsageMetadata = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  provider: 'openAI',
  model: 'gpt-4o',
};

describe('Responses accounting', () => {
  it('does not add metadata when no collected usage exists', () => {
    expect(buildPersistedResponseAccounting({ emittedUsage: [] })).toEqual({});
    expect(buildPersistedResponseAccounting({ collectedUsage: [], emittedUsage: [] })).toEqual({});
  });

  it.each(['activity-label', 'activity-phase', 'reasoning-label'] as const)(
    'retains auxiliary-only %s usage without inventing complete primary coverage',
    (usageType) => {
      const result = buildPersistedResponseAccounting({
        collectedUsage: [],
        emittedUsage: [
          {
            input_tokens: 2,
            output_tokens: 1,
            provider: 'openAI',
            model: 'label-model',
            usage_type: usageType,
            runId: 'label',
            seq: -1,
          },
        ],
      }).accounting;
      expect(result).toMatchObject({
        status: 'unavailable',
        calls: [
          expect.objectContaining({
            model: 'label-model',
            usageType,
            inputTokens: 2,
            outputTokens: 1,
          }),
        ],
      });
      expect(result?.coverage).not.toBe('complete');
      expect(result).not.toHaveProperty('amount');
    },
  );

  it('only quotes persisted accounting when application billing is explicitly enabled', () => {
    const getValueKey = jest.fn(() => 'gpt-4o');
    const billing = {
      getValueKey,
      pricing: {
        getMultiplier: () => 1,
        getCacheMultiplier: () => 1,
      },
    };
    const disabled = buildPersistedResponseAccounting({
      collectedUsage: [usage],
      emittedUsage: [],
      billing,
    });
    expect(disabled.accounting).toMatchObject({ status: 'unavailable' });
    expect(disabled.accounting).not.toHaveProperty('amount');
    expect(getValueKey).not.toHaveBeenCalled();

    const enabled = buildPersistedResponseAccounting({
      collectedUsage: [usage],
      emittedUsage: [],
      billing,
      billingEnabled: true,
    });
    expect(getValueKey).toHaveBeenCalledWith('gpt-4o');
    expect(enabled.accounting).toMatchObject({ status: 'available', basis: 'application_billing' });
  });

  it('does not claim zero dollars when no model usage was reported', () => {
    expect(createResponseAccountingCollector().snapshot()).toEqual({
      status: 'unavailable',
      currency: 'USD',
      coverage: 'none',
      reason: 'usage_unavailable',
      calls: [],
    });
  });

  it('retains actual models and marks configured fallbacks honestly', () => {
    const collector = createResponseAccountingCollector();
    collector.record(
      usage,
      { ls_model_name: 'actual-model' },
      {
        clientOptions: { model: 'configured-model' },
      },
    );
    collector.record({ input_tokens: 1, output_tokens: 2 }, undefined, {
      provider: 'anthropic',
      clientOptions: { model: 'configured-model' },
    });
    expect(collector.snapshot().calls).toEqual([
      expect.objectContaining({ model: 'actual-model', modelSource: 'runtime_reported' }),
      expect.objectContaining({ model: 'configured-model', modelSource: 'configured' }),
    ]);
    expect(collector.snapshot()).not.toHaveProperty('amount');
  });

  it('adds decimal quotes exactly and reports their billing basis', () => {
    const collector = createResponseAccountingCollector({
      quote: (entry) => ({
        amount: entry.output_tokens === 20 ? '0.1' : '0.2',
        basis: 'application_billing',
      }),
    });
    collector.record(usage);
    collector.record({ ...usage, output_tokens: 21 });
    expect(collector.snapshot()).toMatchObject({
      status: 'available',
      coverage: 'complete',
      amount: '0.3',
      basis: 'application_billing',
    });
  });

  it('quotes handoffs using their billed model while retaining invocation provenance', () => {
    const quote = jest.fn((): AccountingQuote => ({ amount: '0', basis: 'application_billing' }));
    const collector = createResponseAccountingCollector({ quote });
    collector.record(usage, { __invoked_model: 'handoff-model' }, { agentId: 'handoff-agent' });
    expect(quote).toHaveBeenCalledWith(
      expect.objectContaining({
        model: usage.model,
        agentId: 'handoff-agent',
      }),
    );
    expect(collector.snapshot()).toMatchObject({
      status: 'available',
      amount: '0',
      calls: [expect.objectContaining({ model: 'handoff-model', modelSource: 'runtime_reported' })],
    });
  });

  it('dedupes stable model response IDs but not distinct identical calls', () => {
    const collector = createResponseAccountingCollector({
      quote: () => ({ amount: '0.01', basis: 'provider_reported' }),
    });
    collector.record(usage, undefined, undefined, 'model-call-1');
    collector.record(usage, undefined, undefined, 'model-call-1');
    collector.record(usage, undefined, undefined, 'model-call-2');
    expect(collector.snapshot().calls).toHaveLength(2);
    expect(collector.snapshot().amount).toBe('0.02');
  });

  it('fails closed on conflicting repeated model responses', () => {
    const collector = createResponseAccountingCollector({
      quote: () => ({ amount: '1', basis: 'provider_reported' }),
    });
    collector.record(usage, undefined, undefined, 'same');
    collector.record({ ...usage, output_tokens: 40 }, undefined, undefined, 'same');
    expect(collector.snapshot()).toMatchObject({
      status: 'unavailable',
      reason: 'conflicting_usage',
    });
    expect(collector.snapshot()).not.toHaveProperty('amount');
  });

  it('does not publish partial or mixed-basis quotes as a run total', () => {
    const quote = jest
      .fn<AccountingQuote | undefined, [UsageMetadata]>()
      .mockReturnValueOnce({ amount: '0.2', basis: 'provider_reported' })
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ amount: '0.3', basis: 'application_billing' });
    const collector = createResponseAccountingCollector({ quote });
    collector.record(usage);
    collector.record({ ...usage, usage_type: 'subagent' });
    expect(collector.snapshot()).toMatchObject({ coverage: 'partial', reason: 'partial_coverage' });
    expect(collector.snapshot()).not.toHaveProperty('amount');
    collector.record(usage);
    expect(collector.snapshot().reason).toBe('mixed_bases');
    expect(collector.snapshot()).not.toHaveProperty('amount');
  });

  it('keeps subagent and summarization cache accounting provider-aware', () => {
    const collector = createResponseAccountingCollector();
    collector.record({ ...usage, usage_type: 'subagent', input_token_details: { cache_read: 30 } });
    collector.record({
      ...usage,
      provider: 'bedrock',
      usage_type: 'summarization',
      total_tokens: 155,
      input_token_details: { cache_read: 30, cache_creation: 5 },
    });
    expect(collector.snapshot().calls).toEqual([
      expect.objectContaining({ usageType: 'subagent', inputTokens: 100, cacheReadTokens: 30 }),
      expect.objectContaining({
        usageType: 'summarization',
        inputTokens: 135,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 5,
      }),
    ]);
  });

  it('treats missing/invalid usage and failed pricing as unavailable, not free', () => {
    const quote = jest.fn(() => {
      throw new Error('pricing unavailable');
    });
    const collector = createResponseAccountingCollector({ quote });
    collector.record(undefined);
    collector.record({ ...usage, input_tokens: -1 });
    collector.record(usage);
    expect(quote).toHaveBeenCalledTimes(1);
    expect(collector.snapshot().calls.map((call) => call.reason)).toEqual([
      'usage_unavailable',
      'invalid_usage',
      'pricing_unavailable',
    ]);
    expect(collector.snapshot()).not.toHaveProperty('amount');
  });

  it.each(['-1', 'NaN', 'Infinity', '1e-4', '0.1234567890123456789'])(
    'rejects invalid USD quote %s',
    (amount) => {
      const collector = createResponseAccountingCollector({
        quote: () => ({ amount, basis: 'provider_reported' }),
      });
      collector.record(usage);
      expect(collector.snapshot().status).toBe('unavailable');
    },
  );

  it('returns defensive snapshots', () => {
    const collector = createResponseAccountingCollector();
    collector.record(usage);
    collector.snapshot().calls[0].model = 'tampered';
    expect(collector.snapshot().calls[0].model).toBe('gpt-4o');
  });

  it('persists real parent/child provenance and includes auxiliary calls without guessing their endpoint price', () => {
    const result = buildCollectedResponseAccounting(
      [usage, { ...usage, model: 'child-model', usage_type: 'subagent' }],
      [
        {
          input_tokens: 2,
          output_tokens: 1,
          provider: 'openAI',
          model: 'label-model',
          usage_type: 'activity-label',
          runId: 'label',
          seq: -1,
        },
      ],
      { quote: () => ({ amount: '0.1', basis: 'application_billing' }) },
    );
    expect(result.coverage).toBe('partial');
    expect(result).not.toHaveProperty('amount');
    expect(result.calls.map((call) => [call.model, call.usageType, call.modelSource])).toEqual([
      ['gpt-4o', 'message', 'unknown'],
      ['child-model', 'subagent', 'unknown'],
      ['label-model', 'activity-label', 'unknown'],
    ]);
  });
});

describe('application-billing quotes', () => {
  const pricing: PricingFns = {
    getMultiplier: ({ tokenType }) => (tokenType === 'prompt' ? 2 : 4),
    getCacheMultiplier: ({ cacheType }) => {
      if (cacheType === 'write1h') return 5;
      return cacheType === 'write' ? 3 : 1;
    },
  };

  it('uses the existing billing computation and identifies its basis', () => {
    const quote = createApplicationBillingQuote({ pricing, getValueKey: () => 'gpt-4o' });
    expect(quote(usage)).toEqual({ amount: '0.000280000000', basis: 'application_billing' });
    expect(
      quote({ ...usage, input_token_details: { cache_read: 20, cache_creation: 10 } }),
    ).toEqual({ amount: '0.000270000000', basis: 'application_billing' });
  });

  it('does not mistake the unknown-model default multiplier for a real price', () => {
    const quote = createApplicationBillingQuote({ pricing, getValueKey: () => undefined });
    expect(quote({ ...usage, model: 'unknown-model' })).toBeUndefined();
    expect(quote({ ...usage, model: undefined })).toBeUndefined();
  });

  it('preserves the distinct one-hour cache-write rate from model-end usage', () => {
    const quote = createApplicationBillingQuote({ pricing, getValueKey: () => 'gpt-4o' });
    expect(
      quote({
        ...usage,
        input_token_details: { cache_read: 20, cache_creation: 10, cache_creation_1h: 5 },
      }),
    ).toEqual({ amount: '0.000280000000', basis: 'application_billing' });
  });

  it('prices the configured billing alias while preserving the provider identity', () => {
    const endpoint = { 'billed-alias': { prompt: 2, completion: 4, context: 1000 } };
    const collector = createResponseAccountingCollector({
      quote: createApplicationBillingQuote({
        pricing,
        getValueKey: () => undefined,
        resolveEndpointTokenConfig: (entry) =>
          entry.provider === 'custom-endpoint' ? endpoint : undefined,
      }),
    });
    collector.record({
      ...usage,
      model: 'billed-alias',
      provider: 'custom-endpoint',
      accountingIdentity: {
        model: 'provider-model',
        provider: 'openAI',
        modelSource: 'provider_reported',
      },
    });
    expect(collector.snapshot()).toMatchObject({
      status: 'available',
      basis: 'application_billing',
      calls: [
        expect.objectContaining({ model: 'provider-model', provider: 'openAI', reason: 'priced' }),
      ],
    });
    expect(Number(collector.snapshot().amount)).toBe(
      computeUsageCostUSD(
        { ...usage, model: 'billed-alias', provider: 'custom-endpoint' },
        pricing,
        endpoint,
      ),
    );
  });

  it('supports explicit endpoint prices for nonstandard models', () => {
    const quote = createApplicationBillingQuote({
      pricing,
      getValueKey: () => undefined,
      resolveEndpointTokenConfig: () => ({ custom: { prompt: 2, completion: 4, context: 1000 } }),
    });
    expect(quote({ ...usage, model: 'custom' })?.basis).toBe('application_billing');
  });

  it('quotes zero application billing for an unlisted local model on a freeOfCharge endpoint', () => {
    const realPricing = createTxMethods(mongoose, {
      matchModelName: (model, endpoint) =>
        matchModelName(model, endpoint as Parameters<typeof matchModelName>[1]),
      findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
    });
    const freeConfig = toFreeTokenConfig();
    const quote = createApplicationBillingQuote({
      pricing: {
        getMultiplier: realPricing.getMultiplier,
        getCacheMultiplier: realPricing.getCacheMultiplier,
      },
      getValueKey: () => undefined,
      resolveEndpointTokenConfig: () => freeConfig,
    });
    const collector = createResponseAccountingCollector({ quote });
    collector.record({ ...usage, model: 'my-local-llama', provider: 'LocalOllama' });

    expect(collector.snapshot()).toMatchObject({
      status: 'available',
      basis: 'application_billing',
      amount: '0',
    });
  });
});

describe('accounting lineage and invocation receipts', () => {
  const priced = () => {
    const collector = createResponseAccountingCollector({
      quote: () => ({ amount: '0.25', basis: 'application_billing' }),
    });
    collector.record(usage);
    return collector.snapshot();
  };
  it('never upgrades missing historical coverage over arbitrarily many priced continuations', () => {
    let result = combineResponseAccounting(undefined, priced());
    for (let segment = 0; segment < 5; segment++) {
      result = combineResponseAccounting(result, priced());
      expect(result).toMatchObject({
        status: 'unavailable',
        coverage: 'partial',
        reason: 'partial_coverage',
      });
      expect(result).not.toHaveProperty('amount');
    }
    expect(result.calls).toHaveLength(6);
    const resumed = createResponseAccountingCollector({
      seed: result,
      quote: () => ({ amount: '0.1', basis: 'application_billing' }),
    });
    resumed.record(usage);
    expect(resumed.snapshot()).toMatchObject({
      status: 'unavailable',
      coverage: 'partial',
      reason: 'partial_coverage',
    });
  });
  it('retains incomplete coverage even when a later segment has conflicting usage', () => {
    const conflict = createResponseAccountingCollector({
      quote: () => ({ amount: '0.25', basis: 'application_billing' }),
    });
    conflict.record(usage, undefined, undefined, 'call');
    conflict.record({ ...usage, input_tokens: 999 }, undefined, undefined, 'call');
    const combined = combineResponseAccounting(
      combineResponseAccounting(undefined, priced()),
      conflict.snapshot(),
    );
    expect(combineResponseAccounting(combined, priced())).toMatchObject({
      status: 'unavailable',
      coverage: 'partial',
      reason: 'conflicting_usage',
    });
  });
  it('preserves complete priced folds and original historical quotes', () => {
    expect(
      combineResponseAccounting(combineResponseAccounting(priced(), priced()), priced()),
    ).toMatchObject({ status: 'available', coverage: 'complete', amount: '0.75' });
    const old = priced();
    const resumed = createResponseAccountingCollector({
      seed: old,
      quote: () => ({ amount: '1', basis: 'application_billing' }),
    });
    resumed.record(usage);
    expect(resumed.snapshot()).toMatchObject({ status: 'available', amount: '1.25' });
    expect(old.amount).toBe('0.25');
  });
  it.each([
    [
      { __invoked_model: 'runtime' },
      { clientOptions: { model: 'configured' } },
      'runtime',
      'runtime_reported',
    ],
    [{}, { clientOptions: { model: 'configured' } }, 'provider', 'provider_reported'],
  ] as const)(
    'preserves captured invocation identity after billing flattens it: %s',
    (metadata, context, model, modelSource) => {
      const raw = { ...usage, model: 'provider' };
      const captured = captureResponseAccountingUsage(raw, metadata, context);
      captured.model = 'billing-fallback';
      const result = buildCollectedResponseAccounting([captured], []);
      expect(result.calls[0]).toMatchObject({ model, modelSource });
      expect(raw.model).toBe('provider');
    },
  );
  it('captures configured-only provenance instead of upgrading it to runtime-reported', () => {
    const captured = captureResponseAccountingUsage(
      { input_tokens: 1, output_tokens: 1 },
      undefined,
      { clientOptions: { model: 'configured' } },
    );
    captured.model = 'configured';
    const repeated = captureResponseAccountingUsage(captured, {
      __invoked_model: 'flattened-model',
    });
    expect(buildCollectedResponseAccounting([repeated], []).calls[0]).toMatchObject({
      model: 'configured',
      modelSource: 'configured',
    });
    expect(
      buildCollectedResponseAccounting([{ ...usage, model: 'legacy-flat' }], []).calls[0],
    ).toMatchObject({ model: 'legacy-flat', modelSource: 'unknown' });
  });
});
