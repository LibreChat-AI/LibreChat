import mongoose from 'mongoose';
import { EModelEndpoint } from 'librechat-data-provider';
import { createTxMethods } from '@librechat/data-schemas';
import type { EndpointTokenConfig } from '~/types';
import {
  computeUsageCostUSD,
  recordCollectedUsage,
  resolveAgentTokenConfig,
  resolveSummarizationEndpointTokenConfig,
} from '~/agents/usage';
import {
  prepareStructuredTokenSpend,
  bulkWriteTransactions,
  prepareTokenSpend,
} from '~/agents/transactions';
import { getModelMaxTokens, matchModelName, findMatchingPattern } from '~/utils';
import { createApplicationBillingQuote } from '~/agents/responses/accounting';
import { toBillingTokenConfig, toFreeTokenConfig } from './custom/initialize';
import { checkBalance } from '~/middleware/checkBalance';
import { buildTokenConfigMap } from './pricing';

/** Adapters: TxDeps types are looser than the utils signatures (string endpoint, undefined miss) */
const { getValueKey, getMultiplier, getCacheMultiplier } = createTxMethods(mongoose, {
  matchModelName: (model, endpoint) => matchModelName(model, endpoint as EModelEndpoint),
  findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
});

const deps = { getValueKey, getMultiplier, getCacheMultiplier };

describe('buildTokenConfigMap', () => {
  it('exposes Bedrock GPT context windows without changing GPT-OSS', () => {
    const models = [
      'us.openai.gpt-6-sol',
      'global.openai.gpt-6-astra',
      'us.openai.gpt-5.6-terra',
      'us.openai.gpt-oss-120b-1:0',
    ];
    const map = buildTokenConfigMap({ modelsConfig: { [EModelEndpoint.bedrock]: models } }, deps);

    for (const model of models.slice(0, 3)) {
      expect(map[EModelEndpoint.bedrock][model].context).toBe(950000);
    }
    expect(map[EModelEndpoint.bedrock][models[3]].context).toBe(128000);
  });

  it('resolves context windows without pricing by default', () => {
    const map = buildTokenConfigMap(
      {
        modelsConfig: {
          [EModelEndpoint.openAI]: ['gpt-4o'],
          [EModelEndpoint.anthropic]: ['claude-3-5-sonnet-20241022'],
        },
      },
      deps,
    );

    expect(map[EModelEndpoint.openAI]['gpt-4o'].context).toBeGreaterThan(100000);
    expect(map[EModelEndpoint.anthropic]['claude-3-5-sonnet-20241022'].context).toBe(200000);
    expect(map[EModelEndpoint.openAI]['gpt-4o'].prompt).toBeUndefined();
    expect(map[EModelEndpoint.openAI]['gpt-4o'].completion).toBeUndefined();
  });

  it('includes pattern-matched pricing when enabled', () => {
    const map = buildTokenConfigMap(
      {
        modelsConfig: {
          [EModelEndpoint.anthropic]: ['claude-3-5-sonnet-20241022'],
        },
        includePricing: true,
      },
      deps,
    );

    const tokenomics = map[EModelEndpoint.anthropic]['claude-3-5-sonnet-20241022'];
    expect(tokenomics.prompt).toBe(3);
    expect(tokenomics.completion).toBe(15);
    expect(tokenomics.cacheWrite).toBe(3.75);
    expect(tokenomics.cacheRead).toBe(0.3);
  });

  it('treats unknown endpoints as custom for context lookups', () => {
    const map = buildTokenConfigMap(
      {
        modelsConfig: { MyProxy: ['gpt-4o-mini'] },
      },
      deps,
    );

    expect(map.MyProxy['gpt-4o-mini'].context).toBeGreaterThan(0);
  });

  it('prefers endpoint token config overrides for context and rates', () => {
    const override: EndpointTokenConfig = {
      'custom-model': { prompt: 1.5, completion: 4.5, context: 32000 },
    };
    const map = buildTokenConfigMap(
      {
        modelsConfig: { MyProxy: ['custom-model', 'gpt-4o-mini'] },
        endpointTokenConfigs: { MyProxy: override },
        includePricing: true,
      },
      deps,
    );

    expect(map.MyProxy['custom-model']).toEqual({
      context: 32000,
      prompt: 1.5,
      completion: 4.5,
    });
    /** Models absent from the override fall back to static tables */
    expect(map.MyProxy['gpt-4o-mini'].context).toBeGreaterThan(0);
    expect(map.MyProxy['gpt-4o-mini'].prompt).toBeGreaterThan(0);
  });

  it('carries static cache rates from the override', () => {
    const override: EndpointTokenConfig = {
      'cached-model': {
        prompt: 3,
        completion: 15,
        context: 200000,
        cacheRead: 0.3,
        cacheWrite: 3.75,
      } as EndpointTokenConfig[string],
    };
    const map = buildTokenConfigMap(
      {
        modelsConfig: { MyProxy: ['cached-model'] },
        endpointTokenConfigs: { MyProxy: override },
        includePricing: true,
      },
      deps,
    );

    expect(map.MyProxy['cached-model']).toEqual({
      context: 200000,
      prompt: 3,
      completion: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
  });

  it('skips endpoints with empty model lists', () => {
    const map = buildTokenConfigMap({ modelsConfig: { [EModelEndpoint.agents]: [] } }, deps);
    expect(map[EModelEndpoint.agents]).toBeUndefined();
  });

  it('applies wildcard zero pricing while preserving built-in and custom context windows', () => {
    const override = toFreeTokenConfig({
      'local-llama': { prompt: 1, completion: 2, context: 65536 },
    });
    const map = buildTokenConfigMap(
      {
        modelsConfig: { LocalFree: ['local-llama', 'gpt-4o', 'claude-sonnet-5-5'] },
        endpointTokenConfigs: { LocalFree: override },
        includePricing: true,
      },
      deps,
    );

    expect(map.LocalFree['local-llama']).toEqual({
      context: 65536,
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(map.LocalFree['gpt-4o']).toEqual({
      context: getModelMaxTokens('gpt-4o', EModelEndpoint.custom),
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(map.LocalFree['claude-sonnet-5-5']).toEqual({
      context: getModelMaxTokens('claude-sonnet-5-5', EModelEndpoint.custom),
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
  });

  it('computes zero usage cost across standard and structured cache tokens with toFreeTokenConfig', () => {
    const freeConfig = toFreeTokenConfig();
    const pricing = { getMultiplier, getCacheMultiplier };

    expect(
      computeUsageCostUSD(
        { model: 'gpt-4o', input_tokens: 50000, output_tokens: 10000 },
        pricing,
        freeConfig,
      ),
    ).toBe(0);

    expect(
      computeUsageCostUSD(
        {
          model: 'claude-sonnet-5-5',
          input_tokens: 300000,
          output_tokens: 5000,
          input_token_details: {
            cache_creation: 100000,
            cache_read: 50000,
            cache_creation_1h: 40000,
          },
        },
        pricing,
        freeConfig,
      ),
    ).toBe(0);

    expect(
      computeUsageCostUSD(
        {
          model: 'gpt-6-cyber',
          input_tokens: 400000,
          output_tokens: 5000,
          input_token_details: {
            cache_creation: 100000,
            cache_read: 50000,
            cache_creation_12h: 40000,
          },
        },
        pricing,
        freeConfig,
      ),
    ).toBe(0);
  });

  it('writes zero-value transactions and leaves balance unchanged for freeOfCharge endpoints', async () => {
    const freeConfig = toFreeTokenConfig();
    const pricing = { getMultiplier, getCacheMultiplier };
    const txMeta = {
      user: 'user-1',
      model: 'gpt-4o',
      context: 'message',
      conversationId: 'convo-1',
      balance: { enabled: true },
      endpointTokenConfig: freeConfig,
    };

    const standardDocs = prepareTokenSpend(
      txMeta,
      { promptTokens: 5000, completionTokens: 2000 },
      pricing,
    );
    const structuredDocs = prepareStructuredTokenSpend(
      { ...txMeta, model: 'claude-sonnet-5-5' },
      {
        promptTokens: { input: 2000, write: 1000, write1h: 500, read: 3000 },
        completionTokens: 1000,
      },
      pricing,
    );
    const allDocs = [...standardDocs, ...structuredDocs];
    expect(allDocs.length).toBe(4);
    for (const entry of allDocs) {
      expect(Math.abs(entry.tokenValue)).toBe(0);
      expect(entry.doc.rate).toBe(0);
    }

    const insertMany = jest.fn().mockResolvedValue(undefined);
    const updateBalance = jest.fn().mockResolvedValue(undefined);
    await bulkWriteTransactions({ user: 'user-1', docs: allDocs }, { insertMany, updateBalance });

    expect(insertMany).toHaveBeenCalledTimes(1);
    expect(updateBalance).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'user-1', incrementValue: 0 }),
    );
  });

  it('admits a zero-credit user in checkBalance when endpointTokenConfig is freeOfCharge', async () => {
    const freeConfig = toFreeTokenConfig();
    const reserveBalance = jest.fn().mockResolvedValue({ reserved: true, balance: 0 });
    const releaseBalanceReservation = jest.fn().mockResolvedValue(undefined);

    const reservation = await checkBalance(
      {
        req: {} as Parameters<typeof checkBalance>[0]['req'],
        res: {} as Parameters<typeof checkBalance>[0]['res'],
        txData: {
          user: 'user-1',
          model: 'gpt-4o',
          endpoint: 'LocalOllama',
          tokenType: 'prompt',
          amount: 10000,
          endpointTokenConfig: freeConfig,
        },
      },
      {
        getMultiplier: (params) => getMultiplier(params as Parameters<typeof getMultiplier>[0]),
        reserveBalance,
        renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
        releaseBalanceReservation,
        logViolation: jest.fn().mockResolvedValue(undefined),
      },
    );

    expect(reserveBalance).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'user-1', amount: 0 }),
    );
    await reservation.release();
    expect(releaseBalanceReservation).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'user-1', amount: 0 }),
    );
  });

  it('derives identical cache prices across advertised rates, billing, usage cost, balance check, subagents, and summarization', async () => {
    const model = 'anthropic/claude-sonnet-4-5';
    const adminConfig = toBillingTokenConfig({
      [model]: { prompt: 6, completion: 30, context: 200000 },
    });
    const pricing = { getMultiplier, getCacheMultiplier };

    // Advertised rates (/api/endpoints/token-config) match the derived ratios (0.1x read, 1.25x write).
    const map = buildTokenConfigMap(
      {
        modelsConfig: { MyGateway: [model] },
        endpointTokenConfigs: { MyGateway: adminConfig },
        includePricing: true,
      },
      deps,
    );
    expect(map.MyGateway[model]).toEqual({
      context: 200000,
      prompt: 6,
      completion: 30,
      cacheRead: 0.6,
      cacheWrite: 7.5,
    });

    // 10,000 uncached input (60,000) + 80,000 cache read (48,000) + 10,000 cache write (75,000) + 1,000 completion (30,000) = 213,000 credits ($0.213).
    const call = {
      model,
      provider: 'anthropic',
      input_tokens: 100_000,
      output_tokens: 1_000,
      input_token_details: { cache_read: 80_000, cache_creation: 10_000 },
    };
    const expectedCredits = 10_000 * 6 + 80_000 * 0.6 + 10_000 * 7.5 + 1_000 * 30;
    const expectedUSD = expectedCredits / 1e6;

    expect(computeUsageCostUSD(call, pricing, adminConfig)).toBeCloseTo(expectedUSD);

    const quote = createApplicationBillingQuote({
      pricing,
      getValueKey,
      resolveEndpointTokenConfig: () => adminConfig,
    });
    expect(Number(quote(call)?.amount)).toBeCloseTo(expectedUSD);

    // Structured transaction with balance on vs balance off (Insights aggregates Transaction.tokenValue).
    for (const balanceEnabled of [true, false]) {
      const insertMany = jest.fn().mockResolvedValue(undefined);
      const updateBalance = jest.fn().mockResolvedValue({});
      await recordCollectedUsage(
        {
          pricing,
          bulkWriteOps: { insertMany, updateBalance },
          spendTokens: jest.fn(),
          spendStructuredTokens: jest.fn(),
        },
        {
          user: 'user-1',
          conversationId: 'convo-1',
          balance: { enabled: balanceEnabled },
          collectedUsage: [call],
          endpointTokenConfig: adminConfig,
        },
      );
      const inserted = insertMany.mock.calls[0][0] as Array<{
        tokenType: string;
        tokenValue: number;
        rateDetail?: Record<string, number>;
      }>;
      const totalDebited = inserted.reduce((sum, doc) => sum + Math.abs(doc.tokenValue), 0);
      expect(totalDebited).toBeCloseTo(expectedCredits);
      expect(inserted.find((doc) => doc.tokenType === 'prompt')?.rateDetail).toMatchObject({
        input: 6,
        read: 0.6,
        write: 7.5,
      });
      if (balanceEnabled) {
        expect(-updateBalance.mock.calls[0][0].incrementValue).toBeCloseTo(expectedCredits);
      } else {
        expect(updateBalance).not.toHaveBeenCalled();
      }
    }

    // Plain transaction and pre-request balance check both use the admin prompt price (6).
    const plainDocs = prepareTokenSpend(
      {
        user: 'user-1',
        model,
        context: 'message',
        conversationId: 'convo-1',
        balance: { enabled: true },
        endpointTokenConfig: adminConfig,
      },
      { promptTokens: 10_000, completionTokens: 1_000 },
      pricing,
    );
    expect(Math.abs(plainDocs[0].tokenValue)).toBe(60_000);
    expect(Math.abs(plainDocs[1].tokenValue)).toBe(30_000);

    const reserveBalance = jest.fn().mockResolvedValue({ reserved: true, balance: 1_000_000 });
    await checkBalance(
      {
        req: {} as Parameters<typeof checkBalance>[0]['req'],
        res: {} as Parameters<typeof checkBalance>[0]['res'],
        txData: {
          user: 'user-1',
          model,
          endpoint: 'MyGateway',
          tokenType: 'prompt',
          amount: 10_000,
          endpointTokenConfig: adminConfig,
        },
      },
      {
        getMultiplier: (params) => getMultiplier(params as Parameters<typeof getMultiplier>[0]),
        reserveBalance,
        renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
        releaseBalanceReservation: jest.fn().mockResolvedValue(undefined),
        logViolation: jest.fn().mockResolvedValue(undefined),
      },
    );
    expect(reserveBalance).toHaveBeenCalledWith(expect.objectContaining({ amount: 60_000 }));

    // Subagent and cross-endpoint summarization resolve the same derived cache rates.
    const subagentConfigs = new Map<string, EndpointTokenConfig | undefined>([
      ['sub-1', adminConfig],
    ]);
    const subagentResolved = resolveAgentTokenConfig({
      agentId: 'sub-1',
      byAgentId: subagentConfigs,
    });
    expect(computeUsageCostUSD(call, pricing, subagentResolved)).toBeCloseTo(expectedUSD);

    const summaryResolved = await resolveSummarizationEndpointTokenConfig({
      appConfig: {
        summarization: { provider: 'MyGateway' },
        endpoints: {
          custom: [
            {
              name: 'MyGateway',
              tokenConfig: { [model]: { prompt: 6, completion: 30, context: 200000 } },
            },
          ],
        },
      } as never,
    });
    expect(computeUsageCostUSD(call, pricing, summaryResolved?.endpointTokenConfig)).toBeCloseTo(
      expectedUSD,
    );
  });
});
