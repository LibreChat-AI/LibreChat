import { HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import {
  sumTokenCounts,
  createOverflowSignal,
  createThresholdClaim,
  createContextPressure,
  resolveCompactionPolicy,
  DEFAULT_COMPACTION_THRESHOLD,
} from './overflow';

const GENERIC = 'The model returned the following errors: The provided request is not valid';

/** One token per character keeps the arithmetic readable. */
const countChars = (message: BaseMessage): number => String(message.content).length;

function prompt(tokens: number): BaseMessage[][] {
  return [[new HumanMessage('x'.repeat(tokens))]];
}

function rejection(message = GENERIC, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), extra);
}

function failCall(
  signal: ReturnType<typeof createOverflowSignal>,
  runId: string,
  tokens: number,
  error: Error,
  summarization = false,
): Error {
  signal.handleChatModelStart(
    {},
    prompt(tokens),
    runId,
    undefined,
    undefined,
    undefined,
    summarization ? { summarization: true } : {},
  );
  signal.handleLLMError(error, runId);
  return error;
}

const codeOf = (error: Error): unknown =>
  (error as Error & { lc_error_code?: unknown }).lc_error_code;

describe('resolveCompactionPolicy', () => {
  it('compacts at 85% and recovers from overflow by default', () => {
    expect(resolveCompactionPolicy(undefined)).toEqual({
      threshold: DEFAULT_COMPACTION_THRESHOLD,
      overflowRecovery: true,
    });
    expect(DEFAULT_COMPACTION_THRESHOLD).toBe(0.85);
  });

  it('honors a configured threshold and both opt-outs', () => {
    expect(resolveCompactionPolicy({ threshold: 0.7 }).threshold).toBe(0.7);
    expect(resolveCompactionPolicy({ threshold: false }).threshold).toBeUndefined();
    expect(resolveCompactionPolicy({ overflowRecovery: false }).overflowRecovery).toBe(false);
  });
});

describe('sumTokenCounts', () => {
  it('sums finite positive counts and reports an empty map as unknown', () => {
    expect(sumTokenCounts({ 0: 10, 1: 5, 2: Number.NaN, 3: -1 })).toBe(15);
    expect(sumTokenCounts({})).toBeUndefined();
    expect(sumTokenCounts(undefined)).toBeUndefined();
  });
});

describe('createContextPressure', () => {
  it('seeds from the starting history, scaled by calibration', () => {
    const pressure = createContextPressure({
      agentId: 'a',
      budget: 1000,
      initialTokens: 400,
      calibrationRatio: 2,
    });
    expect(pressure.ratio()).toBe(0.8);
  });

  it('takes each usage snapshot of its own agent and ignores other agents', () => {
    const pressure = createContextPressure({ agentId: 'a', budget: 1000 });
    expect(pressure.ratio()).toBeUndefined();
    pressure.observe({
      agentId: 'a',
      breakdown: {} as never,
      contextBudget: 500,
      prePruneContextTokens: 400,
      effectiveInstructionTokens: 50,
    });
    expect(pressure.ratio()).toBe(0.9);
    pressure.observe({
      agentId: 'b',
      breakdown: {} as never,
      contextBudget: 500,
      prePruneContextTokens: 10,
    });
    expect(pressure.ratio()).toBe(0.9);
  });
});

describe('createThresholdClaim', () => {
  it('claims at a model boundary once the context crosses the threshold', async () => {
    const pressure = createContextPressure({ agentId: 'a', budget: 100, initialTokens: 84 });
    const claim = createThresholdClaim({ pressure, threshold: 0.85 });
    expect(await claim('model')).toBe(false);
    pressure.observe({ agentId: 'a', breakdown: {} as never, prePruneContextTokens: 85 });
    expect(await claim('model')).toBe(true);
    expect(await claim('terminal')).toBe(false);
  });

  it('does not claim when instructions and tools alone fill the threshold', async () => {
    const pressure = createContextPressure({ agentId: 'a', budget: 100, initialTokens: 10 });
    const claim = createThresholdClaim({ pressure, threshold: 0.85 });
    pressure.observe({
      agentId: 'a',
      breakdown: {} as never,
      prePruneContextTokens: 5,
      effectiveInstructionTokens: 86,
    });
    expect(pressure.ratio()).toBeCloseTo(0.91);
    expect(await claim('model')).toBe(false);
    // History that compaction could shrink still claims.
    pressure.observe({
      agentId: 'a',
      breakdown: {} as never,
      prePruneContextTokens: 40,
      effectiveInstructionTokens: 50,
    });
    expect(await claim('model')).toBe(true);
  });

  it('gives a compaction the user queued the first chance', async () => {
    const pressure = createContextPressure({ agentId: 'a', budget: 100, initialTokens: 10 });
    const queued = jest.fn(async () => true);
    const claim = createThresholdClaim({ pressure, threshold: 0.85, claim: queued });
    expect(await claim('terminal')).toBe(true);
    expect(queued).toHaveBeenCalledWith('terminal', undefined);
  });
});

describe('createOverflowSignal', () => {
  const create = () => createOverflowSignal({ budget: 1000, tokenCounter: countChars });

  it('marks a generic rejection of a near-full prompt as a context overflow', () => {
    const signal = create();
    const error = failCall(signal, 'r1', 850, rejection());
    expect(codeOf(error)).toBe('CONTEXT_OVERFLOW');
  });

  it('leaves the same rejection alone when the prompt was small', () => {
    const signal = create();
    const error = failCall(signal, 'r1', 300, rejection());
    expect(codeOf(error)).toBeUndefined();
  });

  it('recognizes a bare 400 and a rejection nested in the error body', () => {
    const signal = create();
    expect(codeOf(failCall(signal, 'r1', 900, rejection('400 status code (no body)')))).toBe(
      'CONTEXT_OVERFLOW',
    );
    const nested = rejection('upstream failure', { error: { message: GENERIC } });
    expect(codeOf(failCall(create(), 'r2', 900, nested))).toBe('CONTEXT_OVERFLOW');
  });

  it('ignores errors that name their cause or carry an unrelated status', () => {
    const signal = create();
    expect(codeOf(failCall(signal, 'r1', 900, rejection('Invalid API key')))).toBeUndefined();
    expect(codeOf(failCall(signal, 'r2', 900, rejection(GENERIC, { status: 429 })))).toBe(
      undefined,
    );
    const classified = rejection(GENERIC, { lc_error_code: 'MODEL_RATE_LIMIT' });
    expect(codeOf(failCall(signal, 'r3', 900, classified))).toBe('MODEL_RATE_LIMIT');
  });

  it('marks a model call once per run, so a second rejection surfaces instead of looping', () => {
    const signal = create();
    expect(codeOf(failCall(signal, 'r1', 900, rejection()))).toBe('CONTEXT_OVERFLOW');
    expect(codeOf(failCall(signal, 'r2', 900, rejection()))).toBeUndefined();
  });

  it('keeps marking summarizer rejections after the first so its input keeps shrinking', () => {
    const signal = create();
    expect(codeOf(failCall(signal, 's1', 1000, rejection(), true))).toBe('CONTEXT_OVERFLOW');
    expect(codeOf(failCall(signal, 's2', 650, rejection(), true))).toBe('CONTEXT_OVERFLOW');
    expect(codeOf(failCall(signal, 's3', 300, rejection(), true))).toBe('CONTEXT_OVERFLOW');
  });

  it('does not mark a small summarizer request before anything was marked', () => {
    const signal = create();
    expect(codeOf(failCall(signal, 's1', 300, rejection(), true))).toBeUndefined();
  });

  it('forgets a call that completed', () => {
    const signal = create();
    signal.handleChatModelStart({}, prompt(900), 'r1');
    signal.handleLLMEnd({}, 'r1');
    const error = rejection();
    signal.handleLLMError(error, 'r1');
    expect(codeOf(error)).toBeUndefined();
  });

  it('does nothing without a budget', () => {
    const signal = createOverflowSignal({ tokenCounter: countChars });
    expect(codeOf(failCall(signal, 'r1', 900, rejection()))).toBeUndefined();
  });
});
