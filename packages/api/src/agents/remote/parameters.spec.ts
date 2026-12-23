import { initializeModel } from '@librechat/agents';
import { bedrockInputParser, bedrockOutputParser } from 'librechat-data-provider';
import type { Agent, TModelSpec } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CallerParameters } from './parameters';
import { applyCallerParameters, resolveCallerParameters } from './parameters';
import { getLLMConfig } from '~/endpoints/anthropic/llm';

const THINKER = 'claude-opus-4-5-20251101';
const ADAPTIVE = 'claude-sonnet-4-6';

const apply = (
  provider: string,
  model: string,
  own: Record<string, unknown>,
  caller: CallerParameters,
  locked?: Set<string>,
) => applyCallerParameters({ provider, model, own, caller, locked });

/** What the client of the provider sends for these parameters; it throws for a refused mix. */
const claudeRequest = (model: string, parameters: Record<string, unknown>) => {
  const { llmConfig } = getLLMConfig('key', { modelOptions: { model, ...parameters } });
  const client = initializeModel({ provider: 'anthropic', clientOptions: llmConfig } as never);
  return (client as unknown as { invocationParams: () => object }).invocationParams();
};

describe('applyCallerParameters', () => {
  it.each([
    ['openAI', 'gpt-4o', { temperature: 0.5, top_p: 0.9, max_tokens: 100 }],
    ['google', 'gemini-2.5-pro', { temperature: 0.5, topP: 0.9, maxOutputTokens: 100 }],
    ['bedrock', 'amazon.nova-pro-v1:0', { temperature: 0.5, topP: 0.9, maxTokens: 100 }],
    ['mistral', 'mistral-large', { temperature: 0.5, topP: 0.9, maxTokens: 100 }],
    ['anthropic', 'claude-3-5-haiku', { temperature: 0.5, topP: 0.9, maxOutputTokens: 100 }],
  ])('writes the values of a caller under the names of %s', (provider, model, expected) => {
    const caller = { temperature: 0.5, top_p: 0.9, max_tokens: 100 };
    expect(apply(provider, model, { stop: ['x'] }, caller)).toEqual({ stop: ['x'], ...expected });
  });

  it('keeps the value of the agent where the one of the caller does not fit', () => {
    const own = { temperature: 0.3, thinking: false };
    const caller = { temperature: 1.5, presence_penalty: 1 };
    expect(apply('anthropic', ADAPTIVE, own, caller)).toEqual(own);
  });

  it('replaces a value that the agent stores under another name', () => {
    const result = apply(
      'google',
      'gemini-2.5-pro',
      { top_p: 0.2, max_tokens: 500 },
      { top_p: 0.9, max_tokens: 100 },
    );
    expect(result).toEqual({
      topP: 0.9,
      maxOutputTokens: 100,
      top_p: undefined,
      max_tokens: undefined,
    });
  });

  it('holds a custom endpoint to the ranges its admin set', () => {
    const customParams = {
      defaultParamsEndpoint: 'custom',
      paramDefinitions: [
        { key: 'temperature', type: 'number' as const, range: { min: 0, max: 1 } },
      ],
    } as Parameters<typeof applyCallerParameters>[0]['customParams'];
    const target = { provider: 'openAI', model: 'llama', own: { temperature: 0.3 }, customParams };
    expect(applyCallerParameters({ ...target, caller: { temperature: 1.5 } }).temperature).toBe(
      0.3,
    );
    expect(applyCallerParameters({ ...target, caller: { temperature: 0.9 } }).temperature).toBe(
      0.9,
    );
  });

  describe('the output limit', () => {
    it.each([
      ['lowers the limit of the agent', { max_tokens: 500 }, 100, 100],
      ['never raises it', { max_tokens: 500 }, 900, 500],
      ['counts where the agent has none', {}, 900, 900],
    ])('%s', (_case, own, max_tokens, expected) => {
      expect(apply('openAI', 'gpt-4o', own, { max_tokens }).max_tokens).toBe(expected);
    });

    it('stays under what Claude gets without one', () => {
      const own = { thinking: false };
      const caller = { max_tokens: 10_000_000 };
      expect(apply('anthropic', THINKER, own, caller).maxOutputTokens).toBe(64000);
      expect(apply('bedrock', `anthropic.${ADAPTIVE}`, own, caller).maxTokens).toBe(64000);
    });

    it.each([
      ['shrinks the thinking to fit', 2000, { thinkingBudget: 1800 }, 1800],
      ['turns the thinking off where none would fit', 1100, { thinking: false }, undefined],
    ])('%s', (_case, max_tokens, expected, budget) => {
      const result = apply('anthropic', THINKER, {}, { max_tokens });
      expect(result).toEqual({ maxOutputTokens: max_tokens, ...expected });
      const sent = claudeRequest(THINKER, result);
      expect(sent).toMatchObject({ max_tokens });
      expect(Reflect.get(Reflect.get(sent, 'thinking') ?? {}, 'budget_tokens')).toBe(budget);
    });
  });

  describe('temperature and top_p on Claude', () => {
    const both = { temperature: 0.5, top_p: 0.9 };

    it.each([THINKER, ADAPTIVE])('leaves both out while %s thinks', (model) => {
      const result = apply('anthropic', model, {}, both);
      expect(result).toEqual({});
      expect(() => claudeRequest(model, { ...both, topP: both.top_p })).toThrow(/thinking/);
      expect(() => claudeRequest(model, result)).not.toThrow();
    });

    it.each([
      ['both', {}, both, { temperature: 0.5 }],
      [
        'top_p, over the temperature of the agent',
        { temperature: 0.3 },
        { top_p: 0.9 },
        { topP: 0.9 },
      ],
      [
        'temperature, over the topP of the agent',
        { topP: 0.3 },
        { temperature: 0.5 },
        { temperature: 0.5 },
      ],
    ])('sends one of them when the caller sends %s', (_case, own, caller, expected) => {
      const result = apply('anthropic', ADAPTIVE, { thinking: false, ...own }, caller);
      expect(JSON.parse(JSON.stringify(result))).toEqual({ thinking: false, ...expected });
      const { temperature, top_p } = claudeRequest(ADAPTIVE, result) as typeof both;
      expect([temperature, top_p].filter((value) => value != null)).toHaveLength(1);
    });

    it('sends neither to Bedrock while Claude thinks there', () => {
      const model = `anthropic.${ADAPTIVE}`;
      const result = apply('bedrock', model, {}, both);
      const sent = bedrockOutputParser(bedrockInputParser.parse({ model, ...result }));
      expect(sent).not.toHaveProperty('temperature');
      expect(sent).not.toHaveProperty('topP');
    });
  });

  it('never changes what an admin locked, under any name', () => {
    const own = { temperature: 0.3, maxOutputTokens: 5000, thinking: false };
    const caller = { temperature: 0.9, max_tokens: 100 };
    expect(
      apply('anthropic', ADAPTIVE, own, caller, new Set(['temperature', 'max_tokens'])),
    ).toEqual(own);
    /** Applying the caller's temperature would cost the agent its locked top_p. */
    const topP = { topP: 0.2, thinking: false };
    expect(apply('anthropic', ADAPTIVE, topP, { temperature: 0.9 }, new Set(['top_p']))).toEqual(
      topP,
    );
    /** A limit this low would turn off the locked thinking. */
    expect(apply('anthropic', THINKER, {}, { max_tokens: 500 }, new Set(['thinking']))).toEqual({});
    /** This one would leave room to think, but less than the locked budget. */
    const budget = { thinkingBudget: 8000 };
    const lower = { max_tokens: 2000 };
    expect(apply('anthropic', THINKER, budget, lower, new Set(['thinkingBudget']))).toEqual(budget);
    expect(apply('anthropic', THINKER, budget, lower, new Set(['thinking']))).toMatchObject({
      thinkingBudget: 1800,
      maxOutputTokens: 2000,
    });
  });
});

describe('resolveCallerParameters', () => {
  const agent = {
    id: 'agent_1',
    provider: 'openAI',
    model: 'gpt-5',
    model_parameters: { temperature: 0.3, max_tokens: 500 },
  } as unknown as Agent;
  const spec = (preset: object) => ({ name: 's', label: 's', preset }) as TModelSpec;
  const resolve = (
    caller: CallerParameters,
    overrides: Partial<Agent> = {},
    modelSpecs?: { enforce: boolean; list: TModelSpec[] },
  ) =>
    resolveCallerParameters(
      { agent: { ...agent, ...overrides }, caller },
      {
        appConfig: { modelSpecs } as AppConfig,
        loadEndpointConfig: async () => undefined,
        loadReasoningCapabilities: async () => ({ capabilities: {} }) as never,
      },
    );

  it('changes nothing when the caller asks for nothing', async () => {
    expect(await resolve({})).toBeUndefined();
    expect(await resolve({ temperature: null, effort: null })).toBeUndefined();
  });

  it('applies an effort and the other parameters together', async () => {
    expect(await resolve({ effort: 'high', max_tokens: 100 })).toEqual({
      temperature: 0.3,
      max_tokens: 100,
      reasoning_effort: 'high',
    });
  });

  it('applies none of them when the owner does not allow it', async () => {
    const caller = { effort: 'high', temperature: 1, max_tokens: 100 };
    expect(await resolve(caller, { allow_parameter_overrides: false })).toBeUndefined();
    expect(await resolve(caller, { allow_parameter_overrides: null })).toBeDefined();
  });

  it('keeps an effort from failing the run over the temperature of the agent', async () => {
    const parameters = { thinking: false, temperature: 0.3 };
    const claude = { provider: 'anthropic', model: ADAPTIVE, model_parameters: parameters };
    const result = await resolve({ effort: 'high' }, claude as object);
    expect(result).toMatchObject({ effort: 'high', thinking: true, temperature: undefined });
    expect(() => claudeRequest(ADAPTIVE, { ...result })).not.toThrow();
  });

  it.each([
    ['no spec is enforced', false, [{ agent_id: 'agent_1', temperature: 0 }], 1],
    ['the spec is about another agent', true, [{ agent_id: 'agent_2', temperature: 0 }], 1],
    ['one spec of the agent locks it', true, [{ agent_id: 'agent_1', temperature: 0 }], 0.3],
    [
      'one of several locks it',
      true,
      [{ agent_id: 'agent_1' }, { agent_id: 'agent_1', temperature: 0 }],
      0.3,
    ],
  ])('uses the right temperature when %s', async (_case, enforce, presets, expected) => {
    const list = presets.map(spec);
    const result = await resolve({ temperature: 1, max_tokens: 100 }, {}, { enforce, list });
    expect(result).toMatchObject({ temperature: expected, max_tokens: 100 });
  });

  it('keeps an effort out when a spec locks the reasoning', async () => {
    const list = [spec({ agent_id: 'agent_1', reasoning_effort: 'low' })];
    expect(await resolve({ effort: 'high' }, {}, { enforce: true, list })).toBeUndefined();
  });
});
