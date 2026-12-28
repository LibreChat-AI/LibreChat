import { ContentTypes } from 'librechat-data-provider';
import type { TContextUsageEvent, TTokenUsageEvent } from 'librechat-data-provider';
import type { PricingFns } from './transactions';
import { buildUsageRecord, createUsageMeter, priceUsageEvent, recordContextUsage } from './meter';
import Tokenizer from '~/utils/tokenizer';

/** Uses 300 of its 1,000 tokens. */
const snapshot = (summaryTokens = 0): TContextUsageEvent => ({
  runId: 'run-1',
  agentId: 'agent-1',
  breakdown: {
    maxContextTokens: 1000,
    instructionTokens: 50,
    systemMessageTokens: 50,
    dynamicInstructionTokens: 0,
    toolSchemaTokens: 0,
    summaryTokens,
    toolCount: 0,
    messageCount: 1,
    messageTokens: 20,
    availableForMessages: 900,
  },
  contextBudget: 1000,
  remainingContextTokens: 700,
  prePruneContextTokens: 300,
  effectiveInstructionTokens: 50,
  calibrationRatio: 1,
});

const primary = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
const summarizing: TTokenUsageEvent = { ...primary, usage_type: 'summarization' };
const answered = (runId: string, output_tokens: number): TTokenUsageEvent => ({
  input_tokens: 10,
  output_tokens,
  total_tokens: 10 + output_tokens,
  provider: 'openAI',
  runId,
});
const call = (id: string, output: string) => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: { id, name: 'read_file', args: '{"path":"a"}', output },
});
const pricing: PricingFns = {
  getMultiplier: ({ tokenType }) => (tokenType === 'completion' ? 10 : 2),
  getCacheMultiplier: () => null,
};

describe('buildUsageRecord', () => {
  const build = (
    latest: TContextUsageEvent,
    latestUsageIndex: number,
    events: TTokenUsageEvent[],
    rest: Partial<Parameters<typeof buildUsageRecord>[0]> = {},
  ) =>
    buildUsageRecord({
      sink: { latest, latestUsageIndex },
      events,
      encoding: 'o200k_base',
      stoppedAtToolLimit: false,
      ...rest,
    });

  it('keeps a snapshot whose call answered', () => {
    const record = build(snapshot(), 0, [primary]);
    expect(record.contextUsage).toBeDefined();
    expect(record.summaryUsedTokens).toBeUndefined();
    expect(record.usage).toEqual({ input: 10, output: 5, cacheWrite: 0, cacheRead: 0 });
  });

  it('keeps the snapshot that follows a summary, and what the summary left', () => {
    const record = build(snapshot(80), 1, [summarizing, primary]);
    expect(record.contextUsage).toBeDefined();
    /** 300, less the 5 of the summary: the answer's `tokenCount` holds them as well. */
    expect(record.summaryUsedTokens).toBe(295);
  });

  it('keeps what a summary left when the last call reported nothing', () => {
    const record = build(snapshot(80), 1, [summarizing]);
    expect(record.contextUsage).toBeUndefined();
    expect(record.summaryUsedTokens).toBe(295);
  });

  it('drops a snapshot whose call reported nothing', () => {
    const record = build(snapshot(), 1, [primary]);
    expect(record).toEqual({ usage: expect.any(Object) });
  });

  it('takes no answer of another run for its own', () => {
    expect(build(snapshot(), 0, [answered('run-2', 99)]).contextUsage).toBeUndefined();
    const both = build(snapshot(), 0, [answered('run-2', 99), answered('run-1', 7)]);
    expect(both.contextUsage?.completedOutputTokens).toBe(7);
  });

  it('takes out what earlier calls of this run wrote, and only those', () => {
    expect(build(snapshot(80), 1, [answered('run-1', 40)]).summaryUsedTokens).toBe(260);
    const events = [answered('run-2', 999), answered('run-1', 40), answered('run-1', 5)];
    const record = build(snapshot(80), 2, events);
    expect(record.summaryUsedTokens).toBe(260);
    expect(record.contextUsage?.completedOutputTokens).toBe(5);
  });

  it('counts the results that a run keeps past its last snapshot when it stops at the limit', async () => {
    await Tokenizer.initEncoding('o200k_base');
    const sink = { latest: null };
    recordContextUsage(sink, snapshot(), { contentParts: [call('call_1', 'counted already')] });
    const stopped = (rest: Partial<Parameters<typeof buildUsageRecord>[0]>) =>
      build(snapshot(), 0, [primary], {
        sink,
        contentParts: [call('call_1', 'counted already'), call('call_2', 'the kept result')],
        stoppedAtToolLimit: true,
        ...rest,
      }).contextUsage?.retainedToolTokens;
    expect(stopped({})).toBeGreaterThan(0);
    expect(stopped({ maxCountChars: 1 })).toBeUndefined();
    expect(stopped({ stoppedAtToolLimit: false })).toBeUndefined();
  });
});

describe('priceUsageEvent', () => {
  const event = { ...primary, provider: 'openAI', model: 'gpt', agentId: 'agent-1' };

  it('gives a price only when the deployment shows it, and never the agent', () => {
    const { agentId: _agentId, ...shown } = event;
    expect(priceUsageEvent(event)).toEqual(shown);
    expect(priceUsageEvent(event, { enabled: false, pricing })).toEqual(shown);
    const resolveEndpointTokenConfig = jest.fn(() => undefined);
    const priced = priceUsageEvent(event, { enabled: true, pricing, resolveEndpointTokenConfig });
    expect(priced).toEqual({ ...shown, cost: (10 * 2 + 5 * 10) / 1e6 });
    expect(resolveEndpointTokenConfig).toHaveBeenCalledWith({ agentId: 'agent-1' });
  });

  it('gives the usage without a price when the price cannot be found', () => {
    const failing = {
      ...pricing,
      getMultiplier: () => {
        throw new Error('no rates');
      },
    };
    expect(priceUsageEvent(event, { enabled: true, pricing: failing })).not.toHaveProperty('cost');
  });
});

describe('createUsageMeter', () => {
  const answer = { encoding: 'o200k_base' as const, stoppedAtToolLimit: false };

  it('has nothing to tell about a run that called no model', () => {
    expect(createUsageMeter({ enabled: true, pricing }).read(answer)).toBeUndefined();
  });

  it('adds up the calls of the agent and its subagents, and keeps the last context', () => {
    const meter = createUsageMeter({ enabled: true, pricing });
    meter.show(snapshot(), []);
    meter.add(primary, { runId: 'run-1' });
    meter.add({ ...primary, usage_type: 'subagent' });
    meter.show({ ...snapshot(), remainingContextTokens: 600 }, [call('call_1', 'found')]);
    meter.add({ ...primary, usage_type: 'message' }, { runId: 'run-1' });
    const record = meter.read(answer);
    expect(record?.usage).toMatchObject({ input: 30, output: 15 });
    expect(record?.usage?.cost).toBeCloseTo((3 * (10 * 2 + 5 * 10)) / 1e6, 12);
    expect(record?.contextUsage).toMatchObject({ runId: 'run-1', completedOutputTokens: 5 });
  });
});
