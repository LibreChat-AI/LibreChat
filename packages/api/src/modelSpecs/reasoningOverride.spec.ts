import {
  AnthropicEffort,
  EModelEndpoint,
  ReasoningEffort,
  ReasoningParameterFormat,
  ThinkingLevel,
  type TReasoningOverride,
  type TReasoningCapabilityMap,
} from 'librechat-data-provider';
import type { BranchLinkRow, HistoryBranch } from '~/messages/history';
import {
  parseReasoningOverrideRequest,
  resolveReasoningOverride,
  applyRequestReasoningOverride,
  type ReasoningOverrideBase,
  type ReasoningOverrideInput,
  type ReasoningOverrideResult,
} from './reasoningOverride';
import { readBranchFiles } from '~/agents/chat/state';
import { asTurn } from '~/agents/chat/turn.helper';

const baseInput: ReasoningOverrideInput = {
  reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
  endpointOption: {
    model_parameters: { model: 'gpt-5.1', reasoning_effort: 'low' },
    agent: Promise.resolve({ provider: EModelEndpoint.openAI, model: 'gpt-5.1' }),
  },
  endpoint: EModelEndpoint.openAI,
  isAgent: true,
  endpointsConfig: {},
};

const resolve = async (
  overrides: Partial<ReasoningOverrideInput> = {},
): Promise<ReasoningOverrideResult> =>
  resolveReasoningOverride({
    ...baseInput,
    ...overrides,
    endpointOption: {
      ...baseInput.endpointOption,
      ...overrides.endpointOption,
    },
  });

describe('parseReasoningOverrideRequest', () => {
  it('accepts a request that carries no reasoning override', () => {
    expect(parseReasoningOverrideRequest(undefined)).toEqual({ ok: true });
    expect(parseReasoningOverrideRequest(null)).toEqual({ ok: true });
  });

  it('returns the parsed override for a well-formed payload', () => {
    const result = parseReasoningOverrideRequest({
      key: 'reasoning_effort',
      value: ReasoningEffort.high,
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.reasoningOverride).toEqual({
      key: 'reasoning_effort',
      value: ReasoningEffort.high,
    });
  });

  it('rejects an unknown key rather than passing it to the resolver', () => {
    expect(
      parseReasoningOverrideRequest({ key: 'not_a_reasoning_field', value: ReasoningEffort.high }),
    ).toEqual({
      ok: false,
      reason: 'invalid-reasoning-override',
    });
  });

  it('rejects a payload that is not an object', () => {
    expect(parseReasoningOverrideRequest('reasoning_effort')).toEqual({
      ok: false,
      reason: 'invalid-reasoning-override',
    });
  });
});

describe('resolveReasoningOverride', () => {
  it('applies a supported override and records the existing value', async () => {
    const result = await resolve();

    expect(result).toEqual({
      ok: true,
      modelParameters: {
        model: 'gpt-5.1',
        reasoning_effort: 'high',
      },
      reasoningOverrideBase: {
        key: 'reasoning_effort',
        hadValue: true,
        value: 'low',
      },
    });
  });

  it('rejects an override whose field does not belong to the effective provider', async () => {
    const result = await resolve({
      reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it.each([
    [EModelEndpoint.anthropic, 'claude-sonnet-4-6', { key: 'effort', value: 'max' }],
    [EModelEndpoint.google, 'gemini-3-pro', { key: 'thinkingLevel', value: ThinkingLevel.high }],
    [EModelEndpoint.google, 'gemini-2.5-pro', { key: 'thinkingBudget', value: 32768 }],
  ])('applies the supported %s reasoning field', async (endpoint, model, reasoningOverride) => {
    const result = await resolve({
      endpoint,
      reasoningOverride: reasoningOverride as TReasoningOverride,
      endpointOption: {
        model_parameters: { model },
        agent: Promise.resolve({ provider: endpoint, model }),
      },
    });

    expect(result).toMatchObject({
      ok: true,
      modelParameters: {
        model,
        [reasoningOverride.key]: reasoningOverride.value,
        thinking: true,
      },
    });
  });

  it('rejects the wrong Google reasoning field for Gemini 2.5', async () => {
    const result = await resolve({
      endpoint: EModelEndpoint.google,
      reasoningOverride: { key: 'thinkingLevel', value: ThinkingLevel.high },
      endpointOption: {
        model_parameters: { model: 'gemini-2.5-pro' },
        agent: Promise.resolve({ provider: EModelEndpoint.google, model: 'gemini-2.5-pro' }),
      },
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it('rejects overrides for custom endpoints that disable reasoning parameters', async () => {
    const result = await resolve({
      endpoint: 'QwenCompatible',
      isAgent: true,
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      endpointOption: {
        model_parameters: { model: 'qwen3-max' },
        agent: Promise.resolve({ provider: 'QwenCompatible', model: 'qwen3-max' }),
      },
      endpointsConfig: {
        QwenCompatible: {
          order: 0,
          type: EModelEndpoint.custom,
          customParams: { reasoningFormat: ReasoningParameterFormat.disabled },
        },
      },
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it.each([
    ['anthropic.claude-sonnet-4-6-v1:0', 'effort', 'high'],
    ['moonshot.kimi-k2.5', 'reasoning_effort', 'high'],
    ['zai.glm-4.7', 'reasoning_effort', 'high'],
  ])('applies the Bedrock model-family reasoning field for %s', async (model, key, value) => {
    const result = await resolve({
      endpoint: EModelEndpoint.bedrock,
      reasoningOverride: { key, value } as TReasoningOverride,
      endpointOption: {
        model_parameters: { model },
        agent: Promise.resolve({ provider: EModelEndpoint.bedrock, model }),
      },
    });

    expect(result).toMatchObject({
      ok: true,
      modelParameters: { model, [key]: value },
    });
  });

  it('preserves the saved base value for a repeated override key', async () => {
    const existingBase = {
      key: 'reasoning_effort' as const,
      hadValue: true,
      value: 'medium',
    };
    const result = await resolve({ reasoningOverrideBase: existingBase });

    expect(result).toMatchObject({ ok: true, reasoningOverrideBase: existingBase });
  });

  it('uses a custom-backed agent provider default when validating its override', async () => {
    const result = await resolve({
      endpoint: EModelEndpoint.agents,
      reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
      endpointOption: {
        model_parameters: { model: 'claude-sonnet-4-6', effort: 'low' },
        agent: Promise.resolve({ provider: 'ClaudeProxy', model: 'claude-sonnet-4-6' }),
      },
      endpointsConfig: {
        ClaudeProxy: {
          order: 0,
          type: EModelEndpoint.custom,
          customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic },
        },
      },
    });

    expect(result).toMatchObject({
      ok: true,
      modelParameters: { effort: 'high' },
    });
  });
  it('accepts the effort level advertised by a non-agent custom endpoint', async () => {
    const result = await resolve({
      endpoint: 'Mock Provider A',
      endpointType: EModelEndpoint.custom,
      parsedModel: 'mock-model-a',
      isAgent: false,
      reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
      endpointOption: {
        endpointType: EModelEndpoint.custom,
        model_parameters: { model: 'mock-model-a' },
      },
      endpointsConfig: {
        'Mock Provider A': {
          order: 0,
          type: EModelEndpoint.custom,
          customParams: {
            defaultParamsEndpoint: EModelEndpoint.anthropic,
            paramDefinitions: [{ key: 'effort' }],
          },
        },
      },
    });

    expect(result).toMatchObject({
      ok: true,
      modelParameters: { model: 'mock-model-a', effort: AnthropicEffort.high, thinking: true },
    });
  });

  describe('a thinking budget range the operator widened past the built-in maximum', () => {
    const wideBudget = (value: number) =>
      resolve({
        endpoint: 'Mock Provider A',
        endpointType: EModelEndpoint.custom,
        parsedModel: 'mock-model-a',
        isAgent: false,
        reasoningOverride: { key: 'thinkingBudget', value },
        endpointOption: {
          endpointType: EModelEndpoint.custom,
          model_parameters: { model: 'mock-model-a' },
        },
        endpointsConfig: {
          'Mock Provider A': {
            order: 0,
            type: EModelEndpoint.custom,
            customParams: {
              defaultParamsEndpoint: EModelEndpoint.anthropic,
              paramDefinitions: [
                { key: 'thinkingBudget', range: { min: 1024, max: 500000, step: 1024 } },
              ],
            },
          },
        },
      });

    it('parses and applies a budget inside the configured range', async () => {
      expect(parseReasoningOverrideRequest({ key: 'thinkingBudget', value: 300032 })).toEqual({
        ok: true,
        reasoningOverride: { key: 'thinkingBudget', value: 300032 },
      });
      await expect(wideBudget(300032)).resolves.toMatchObject({
        ok: true,
        modelParameters: { thinkingBudget: 300032 },
      });
    });

    it('still rejects a budget above the configured range', async () => {
      await expect(wideBudget(600064)).resolves.toEqual({
        ok: false,
        reason: 'invalid-reasoning-override',
      });
    });
  });

  it('rejects an override for a field owned by an enforced model spec', async () => {
    const result = await resolve({
      enforcedModelSpecFields: new Set(['reasoning_effort']),
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });
});

describe('applyRequestReasoningOverride branch inheritance', () => {
  const { endpointOption, ...input } = baseInput;
  const { reasoningOverride: _picked, ...withoutPick } = input as typeof input & {
    reasoningOverride?: unknown;
  };
  const high = { key: 'reasoning_effort', value: ReasoningEffort.high };
  const low = { key: 'reasoning_effort', value: ReasoningEffort.low };
  const link = (
    messageId: string,
    parentMessageId: string,
    isCreatedByUser: boolean,
    reasoningOverride?: unknown,
  ): BranchLinkRow => ({
    messageId,
    parentMessageId,
    isCreatedByUser,
    ...(reasoningOverride != null && { reasoningOverride }),
  });
  /** `user-1` picked high; `user-2` picked low and was regenerated as `user-2b`, which picked none. */
  const links: BranchLinkRow[] = [
    link('user-1', '00000000-0000-0000-0000-000000000000', true, high),
    link('assistant-1', 'user-1', false),
    link('user-2', 'assistant-1', true, low),
    link('assistant-2', 'user-2', false),
    link('user-2b', 'assistant-1', true),
    link('assistant-2b', 'user-2b', false),
  ];
  type BranchRequest = {
    user: { id: string };
    historyBranch?: HistoryBranch;
    resolvedConversation?: { conversationId: string; messageHistoryRevision?: string };
    resumeReplayed?: boolean;
    body: Record<string, unknown> & { endpointOption: typeof endpointOption };
  };
  const request = (body: Record<string, unknown> = {}): BranchRequest => ({
    user: { id: 'user-1' },
    body: {
      conversationId: 'convo-1',
      parentMessageId: 'assistant-1',
      ...body,
      endpointOption: {
        ...endpointOption,
        model_parameters: { ...endpointOption.model_parameters },
      },
    } as Record<string, unknown> & { endpointOption: typeof endpointOption },
  });

  it('applies and records the level the branch last ran at when the turn picks none', async () => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = request();

    await expect(
      applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks }),
    ).resolves.toBe(true);

    expect(getBranchLinks).toHaveBeenCalledTimes(1);
    expect(getBranchLinks).toHaveBeenCalledWith({ user: 'user-1', conversationId: 'convo-1' });
    expect(req.body.endpointOption.model_parameters).toMatchObject({ reasoning_effort: 'high' });
    expect(req.body.reasoningOverride).toEqual(high);
  });

  it('keeps only the active branch edges on the request, with the scoped revision', async () => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req: BranchRequest = {
      ...request(),
      resolvedConversation: { conversationId: 'convo-1', messageHistoryRevision: 'r1' },
    };

    await applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks });

    expect(req.historyBranch).toEqual({
      user: 'user-1',
      conversationId: 'convo-1',
      parentMessageId: 'assistant-1',
      revision: 'r1',
      parents: new Map(links.slice(0, 2).map((row) => [row.messageId, row.parentMessageId])),
    });
  });

  it('keeps which files the branch carries, unless a message of it is missing', async () => {
    const carried = links.map((row) => ({ ...row, files: [{ file_id: `${row.messageId}.pdf` }] }));
    const read = async (rows: typeof carried) => {
      const req = request();
      const getBranchLinks = jest.fn().mockResolvedValue(rows);
      await applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks });
      return readBranchFiles(req, 'convo-1', 'assistant-1')?.ids;
    };
    expect(await read(carried)).toEqual(['assistant-1.pdf', 'user-1.pdf']);
    expect(await read(carried.filter((row) => row.messageId !== 'user-1'))).toBeUndefined();
  });

  it('keeps a useful hint when no level is found on the branch', async () => {
    const unpicked = links.map((row) => ({ ...row, reasoningOverride: undefined }));
    const getBranchLinks = jest.fn().mockResolvedValue(unpicked);
    const req = request({ parentMessageId: 'user-1' });
    const before = req.body.endpointOption;

    await expect(
      applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks }),
    ).resolves.toBe(true);

    expect(req.body.endpointOption).toBe(before);
    expect(req.body).not.toHaveProperty('reasoningOverride');
    expect(req.historyBranch?.parentMessageId).toBe('user-1');
  });

  it.each([
    ['the nearest message that picked a level', 'assistant-2', low],
    ['a level picked above, not one a sibling branch picked', 'assistant-2b', high],
  ])('inherits %s', async (_label, parentMessageId, expected) => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = request({ parentMessageId });

    await applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks });

    expect(req.body.reasoningOverride).toEqual(expected);
  });

  it('inherits nothing from a head the rows do not know', async () => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = request({ parentMessageId: 'unsaved' });

    await expect(
      applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks }),
    ).resolves.toBe(true);

    expect(req.body).not.toHaveProperty('reasoningOverride');
  });

  it('does not consult the branch when the turn picks a level', async () => {
    const getBranchLinks = jest.fn();
    const req = request();

    await applyRequestReasoningOverride(req, {
      ...withoutPick,
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.low },
      getBranchLinks,
    });

    expect(getBranchLinks).not.toHaveBeenCalled();
    expect(req.historyBranch).toBeUndefined();
    expect(req.body.endpointOption.model_parameters).toMatchObject({ reasoning_effort: 'low' });
  });

  it('skips an inherited level the target no longer takes instead of refusing the turn', async () => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = request();
    const before = req.body.endpointOption;

    await expect(
      applyRequestReasoningOverride(req, {
        ...withoutPick,
        enforcedModelSpecFields: new Set(['reasoning_effort']),
        getBranchLinks,
      }),
    ).resolves.toBe(true);

    expect(req.body.endpointOption).toBe(before);
    expect(req.body).not.toHaveProperty('reasoningOverride');
    expect(req.historyBranch?.parentMessageId).toBe('assistant-1');
  });

  it.each([
    ['a new conversation', { conversationId: 'new' }],
    ['a first turn', { parentMessageId: '00000000-0000-0000-0000-000000000000' }],
    ['an edit', { isEdited: true }],
    ['an edit from the browser', { editedContent: { index: 0, text: 'changed' } }],
    ['a regeneration', { isRegenerate: true }],
    ['a continuation', { isContinued: true }],
  ])('does not inherit for %s, and keeps no rows', async (_label, body) => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = request(body);

    await applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks });

    expect(getBranchLinks).not.toHaveBeenCalled();
    expect(req.body).not.toHaveProperty('reasoningOverride');
    expect(req.historyBranch).toBeUndefined();
  });

  it.each([
    ['applies it while thinking is on', true],
    ['skips it while thinking is switched off', false],
  ])('for an inherited thinking budget, %s', async (_label, thinking) => {
    const model = 'gemini-2.5-pro';
    const getBranchLinks = jest.fn().mockResolvedValue([
      link('user-1', '00000000-0000-0000-0000-000000000000', true, {
        key: 'thinkingBudget',
        value: 32768,
      }),
      link('assistant-1', 'user-1', false),
    ]);
    const req = request();
    req.body.endpointOption = {
      model_parameters: { model, thinking },
      agent: Promise.resolve({ provider: EModelEndpoint.google, model }),
    };

    await expect(
      applyRequestReasoningOverride(req, {
        ...withoutPick,
        endpoint: EModelEndpoint.google,
        getBranchLinks,
      }),
    ).resolves.toBe(true);

    expect(req.body.endpointOption.model_parameters).toMatchObject(
      thinking ? { thinking: true, thinkingBudget: 32768 } : { thinking: false },
    );
    expect('reasoningOverride' in req.body).toBe(thinking);
  });

  it('does not inherit for a resumed turn, which replays its own parameters', async () => {
    const getBranchLinks = jest.fn().mockResolvedValue(links);
    const req = { ...request(), resumeReplayed: true };

    await applyRequestReasoningOverride(req, { ...withoutPick, getBranchLinks });

    expect(getBranchLinks).not.toHaveBeenCalled();
    expect(req.historyBranch).toBeUndefined();
  });

  it('reads nothing when no loader is supplied', async () => {
    const req = request();

    await expect(applyRequestReasoningOverride(req, withoutPick)).resolves.toBe(true);

    expect(req.historyBranch).toBeUndefined();
  });
});

describe('applyRequestReasoningOverride', () => {
  const { reasoningOverride, endpointOption, ...input } = baseInput;
  const request = () => ({
    body: {
      endpointOption: {
        ...endpointOption,
        model_parameters: { ...endpointOption.model_parameters },
        endpoint: EModelEndpoint.agents,
      },
    },
  });

  it('leaves a request without an override untouched', async () => {
    const req = request();
    const before = req.body.endpointOption;
    const parameters = { ...before.model_parameters };

    await expect(applyRequestReasoningOverride(req, input)).resolves.toBe(true);

    expect(req.body.endpointOption).toBe(before);
    expect(req.body.endpointOption.model_parameters).toEqual(parameters);
    expect(req).not.toHaveProperty('reasoningOverrideBase');
  });

  it('applies the override and records the base snapshot on the request', async () => {
    const req: ReturnType<typeof request> & { reasoningOverrideBase?: ReasoningOverrideBase } =
      request();

    await expect(applyRequestReasoningOverride(req, { ...input, reasoningOverride })).resolves.toBe(
      true,
    );

    expect(req.body.endpointOption).toMatchObject({
      endpoint: EModelEndpoint.agents,
      model_parameters: { model: 'gpt-5.1', reasoning_effort: 'high' },
    });
    expect(req.reasoningOverrideBase).toEqual({
      key: 'reasoning_effort',
      hadValue: true,
      value: 'low',
    });
  });

  describe('for an agent whose owner lets nobody change its parameters', () => {
    const closed = (allowed: boolean | null) => {
      const { body } = request();
      const agent = { id: 'agent_1', provider: 'openAI', model: 'gpt-5.1' };
      const option = {
        ...body.endpointOption,
        agent: { ...agent, allow_parameter_overrides: allowed },
      };
      return { body: { ...body, endpointOption: option, reasoningOverride } };
    };

    it('drops the pick and does not keep it for the next turns', async () => {
      const req = closed(false);
      const getBranchLinks = jest.fn();
      const asks = { ...input, isAgent: true, reasoningOverride, getBranchLinks };

      await expect(applyRequestReasoningOverride(req, asks)).resolves.toBe(true);

      expect(req.body.reasoningOverride).toBeUndefined();
      expect(req.body.endpointOption.model_parameters).toMatchObject({ reasoning_effort: 'low' });
      expect(getBranchLinks).not.toHaveBeenCalled();
    });

    it('takes the pick back out of a paused turn that goes on', async () => {
      const req = {
        ...closed(false),
        resumeReplayed: true,
        reasoningOverrideBase: { key: 'reasoning_effort' as const, hadValue: true, value: 'low' },
      };
      req.body.endpointOption.model_parameters.reasoning_effort = 'high' as never;

      await applyRequestReasoningOverride(req, { ...input, isAgent: true, reasoningOverride });

      expect(req.body.endpointOption.model_parameters.reasoning_effort).toBe('low');
    });

    it.each([true, null])('applies it when the setting is %s', async (allowed) => {
      const req = closed(allowed);
      await applyRequestReasoningOverride(req, { ...input, isAgent: true, reasoningOverride });
      expect(req.body.endpointOption.model_parameters.reasoning_effort).toBe('high');
    });
  });

  it('refuses a malformed override without touching the request', async () => {
    const req = request();
    const before = req.body.endpointOption;

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: { key: 'not_a_reasoning_field', value: 'high' },
      }),
    ).resolves.toBe(false);

    expect(req.body.endpointOption).toBe(before);
    expect(req).not.toHaveProperty('reasoningOverrideBase');
  });

  it('refuses an unsupported override without touching the request', async () => {
    const req = request();
    const before = req.body.endpointOption;
    const parameters = { ...before.model_parameters };

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
      }),
    ).resolves.toBe(false);

    expect(req.body.endpointOption).toBe(before);
    expect(req.body.endpointOption.model_parameters).toEqual(parameters);
    expect(req).not.toHaveProperty('reasoningOverrideBase');
  });

  /* A replayed resume override is trusted server state captured when it was
     valid; the endpoint's config may have moved on since the pause. Refusing
     would brick the checkpoint, so the stale override is stripped and the
     resume proceeds on defaults. */
  it('strips a malformed replayed override instead of refusing the resume', async () => {
    const base = request();
    const req = {
      resumeReplayed: true,
      ...base,
      body: {
        ...base.body,
        reasoningOverride: { key: 'not_a_reasoning_field', value: 'high' },
      },
    };
    const before = req.body.endpointOption;

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: req.body.reasoningOverride,
      }),
    ).resolves.toBe(true);

    expect(req.body.reasoningOverride).toBeUndefined();
    expect(req.body.endpointOption).toBe(before);
    expect(req).not.toHaveProperty('reasoningOverrideBase');
  });

  it('strips a replayed override the endpoint no longer accepts instead of refusing the resume', async () => {
    const base = request();
    const req = {
      resumeReplayed: true,
      ...base,
      body: {
        ...base.body,
        reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
      },
    };
    const before = req.body.endpointOption;
    const parameters = { ...before.model_parameters };

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: req.body.reasoningOverride,
      }),
    ).resolves.toBe(true);

    expect(req.body.reasoningOverride).toBeUndefined();
    expect(req.body.endpointOption).toBe(before);
    expect(req.body.endpointOption.model_parameters).toEqual(parameters);
    expect(req).not.toHaveProperty('reasoningOverrideBase');
  });

  /* A durable queued turn carries the override it was validated with at
     enqueue time; the agent may have changed while it waited. Refusing would
     dead-letter the turn, so its admission degrades to defaults like a resume. */
  it('strips an override a queued turn admission no longer supports instead of refusing it', async () => {
    const base = request();
    const req = {
      ...asTurn({
        triggered: true,
        body: { agentContinuationAdmission: { source: 'agent-queued-turn' } },
      }),
      ...base,
      body: {
        ...base.body,
        reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
        agentContinuationAdmission: {
          source: 'agent-queued-turn',
          sourceId: 'queued-turn-1',
          claimId: 'claim-1',
          claimBy: 'worker-1',
        },
      },
    };
    const before = req.body.endpointOption;
    const parameters = { ...before.model_parameters };

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: req.body.reasoningOverride,
      }),
    ).resolves.toBe(true);

    expect(req.body.reasoningOverride).toBeUndefined();
    expect(req.body.endpointOption.model_parameters).toEqual(parameters);
  });

  it('still refuses an unsupported override on a trigger request that is not a queued turn admission', async () => {
    const base = request();
    const req = {
      ...asTurn({ triggered: true }),
      ...base,
      body: {
        ...base.body,
        reasoningOverride: { key: 'effort', value: AnthropicEffort.high },
      },
    };

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: req.body.reasoningOverride,
      }),
    ).resolves.toBe(false);
  });

  /* The resume replays the paused turn's parameters with the override already
     applied, so degrading has to invert that application from the replayed
     base: the pre-override value returns and the thinking flag the override
     forced on comes off, or the provider still receives what was refused. */
  it('restores the pre-override parameters from the replayed base when degrading', async () => {
    const base = request();
    const req = {
      resumeReplayed: true,
      reasoningOverrideBase: {
        key: 'reasoning_effort' as const,
        hadValue: true,
        value: 'low',
        thinkingHadValue: false,
      },
      ...base,
      body: {
        ...base.body,
        reasoningOverride: { key: 'effort', value: 'high' },
        endpointOption: {
          ...base.body.endpointOption,
          model_parameters: {
            ...base.body.endpointOption.model_parameters,
            reasoning_effort: 'high',
            thinking: true,
          },
        },
      },
    };

    await expect(
      applyRequestReasoningOverride(req, {
        ...input,
        reasoningOverride: { key: 'effort', value: 'high' },
      }),
    ).resolves.toBe(true);

    expect(req.body.reasoningOverride).toBeUndefined();
    expect(req.body.endpointOption.model_parameters).toMatchObject({
      model: 'gpt-5.1',
      reasoning_effort: 'low',
    });
    expect(req.body.endpointOption.model_parameters).not.toHaveProperty('thinking');
    expect(req.reasoningOverrideBase).toEqual({
      key: 'reasoning_effort',
      hadValue: true,
      value: 'low',
      thinkingHadValue: false,
    });
  });
});

describe('resolveReasoningOverride: declared Azure deployment efforts', () => {
  const endpointsConfig = {
    [EModelEndpoint.azureOpenAI]: {
      userProvide: false,
      order: 0,
      modelReasoningEfforts: { 'production-west': ['low', 'high'] },
    },
  };
  const direct = (model: string, overrides: Partial<ReasoningOverrideInput> = {}) =>
    resolve({
      endpoint: EModelEndpoint.azureOpenAI,
      isAgent: false,
      endpointsConfig,
      endpointOption: { agent: undefined, model_parameters: { model } },
      ...overrides,
    });

  it('applies a declared effort to the request for a named deployment', async () => {
    const result = await direct('production-west');
    expect(result).toMatchObject({
      ok: true,
      modelParameters: { model: 'production-west', reasoning_effort: ReasoningEffort.high },
    });
  });

  it('applies a declared effort for an agent on the deployment', async () => {
    const result = await direct('production-west', {
      isAgent: true,
      endpoint: EModelEndpoint.agents,
      endpointOption: {
        model_parameters: {},
        agent: Promise.resolve({
          provider: EModelEndpoint.azureOpenAI,
          model: 'production-west',
        }),
      },
    });
    expect(result).toMatchObject({
      ok: true,
      modelParameters: { reasoning_effort: ReasoningEffort.high },
    });
  });

  it('refuses an effort the deployment does not declare', async () => {
    const result = await direct('production-west', {
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.medium },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it.each(['production-chat', 'constructor'])(
    'refuses an override for the undeclared model %s',
    async (model) => {
      const result = await direct(model);
      expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
    },
  );

  it('refuses an override on a deployment whose effort a model spec locks', async () => {
    const result = await direct('production-west', {
      enforcedModelSpecFields: new Set(['reasoning_effort']),
    });
    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });
});

describe('resolveReasoningOverride: OpenRouter per-model efforts', () => {
  const model = 'openai/gpt-6.1-sol';
  const openRouterInput = (
    value: ReasoningEffort,
    capabilities: TReasoningCapabilityMap,
  ): Partial<ReasoningOverrideInput> => ({
    reasoningOverride: { key: 'reasoning_effort', value },
    endpoint: 'OpenRouter',
    endpointType: EModelEndpoint.custom,
    isAgent: false,
    /** The base fixture's loaded agent would otherwise replace this target. */
    endpointOption: { model_parameters: { model }, agent: null },
    endpointsConfig: {
      OpenRouter: {
        order: 0,
        customParams: {
          defaultParamsEndpoint: 'openrouter',
          reasoningFormat: ReasoningParameterFormat.reasoningEffort,
        },
      },
    },
    reasoningCapabilities: capabilities,
  });

  it('accepts an effort the model supports', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.low, {
        OpenRouter: { [model]: { efforts: ['low', 'high'] } },
      }),
    );

    expect(result.ok).toBe(true);
  });

  it('rejects an effort the model does not support', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.max, {
        OpenRouter: { [model]: { efforts: ['low', 'high'] } },
      }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it('rejects none for a model whose reasoning is mandatory', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.none, {
        OpenRouter: { [model]: { efforts: ['none', 'low'], mandatory: true } },
      }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it('rejects an effort for a model the provider lists without reasoning', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.low, { OpenRouter: { [model]: { efforts: [] } } }),
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-reasoning-override' });
  });

  it('accepts Auto for a model the provider lists without reasoning, so a stale effort can be cleared', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.unset, { OpenRouter: { [model]: { efforts: [] } } }),
    );

    expect(result.ok).toBe(true);
  });

  it('accepts an effort for a model the catalog does not list, such as an alias', async () => {
    const result = await resolve(
      openRouterInput(ReasoningEffort.max, { OpenRouter: { 'meta/other': { efforts: ['low'] } } }),
    );

    expect(result.ok).toBe(true);
  });

  it('keeps the generic list while the endpoint capabilities are unknown', async () => {
    const result = await resolve(openRouterInput(ReasoningEffort.max, {}));

    expect(result.ok).toBe(true);
  });
});

describe('applyRequestReasoningOverride: capability loading', () => {
  const makeReq = (model = 'openai/gpt-6.1-sol') => ({
    body: { endpointOption: { model_parameters: { model }, agent: null } },
  });
  const openRouter = {
    endpoint: 'OpenRouter',
    endpointType: EModelEndpoint.custom,
    isAgent: false,
    endpointsConfig: {
      OpenRouter: {
        order: 0,
        customParams: {
          defaultParamsEndpoint: 'openrouter',
          reasoningFormat: ReasoningParameterFormat.reasoningEffort,
        },
      },
    },
  };
  const effort = { key: 'reasoning_effort', value: ReasoningEffort.high };

  it('does not load capabilities for a request without an override', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      loadReasoningCapabilities: load,
    });

    expect(load).not.toHaveBeenCalled();
  });

  it('loads capabilities once for an OpenRouter effort override', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      reasoningOverride: effort,
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith('OpenRouter');
  });

  it('does not load capabilities when the administrator defined reasoning_effort', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));
    const explicit = {
      ...openRouter,
      endpointsConfig: {
        OpenRouter: {
          order: 0,
          customParams: {
            defaultParamsEndpoint: 'openrouter',
            paramDefinitions: [{ key: 'reasoning_effort' }],
          },
        },
      },
    };

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...explicit,
      reasoningOverride: effort,
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it('does not load capabilities for an Auto override, which sends no effort', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.unset },
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it('accepts Auto while the catalog is unavailable', async () => {
    const load = jest.fn(async () => {
      throw new Error('upstream down');
    });

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.unset },
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(true);
  });

  it('does not load capabilities when the target is not OpenRouter', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    const applied = await applyRequestReasoningOverride(makeReq('gpt-5.1'), {
      endpoint: EModelEndpoint.openAI,
      isAgent: false,
      endpointsConfig: {},
      reasoningOverride: effort,
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects a disabled endpoint without loading the catalog', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));
    const disabled = {
      ...openRouter,
      endpointsConfig: {
        OpenRouter: {
          order: 0,
          customParams: {
            defaultParamsEndpoint: 'openrouter',
            reasoningFormat: ReasoningParameterFormat.disabled,
          },
        },
      },
    };

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...disabled,
      reasoningOverride: effort,
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it.each(['appliedModelSpecPrivateFields', 'enforcedModelSpecFields'])(
    'rejects an effort a model spec locks through %s without loading the catalog',
    async (field) => {
      const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

      const applied = await applyRequestReasoningOverride(makeReq(), {
        ...openRouter,
        [field]: new Set(['reasoning_effort']),
        reasoningOverride: effort,
        loadReasoningCapabilities: load,
      });

      expect(applied).toBe(false);
      expect(load).not.toHaveBeenCalled();
    },
  );

  it('does not load capabilities for an override that is not an effort', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      reasoningOverride: { key: 'thinkingBudget', value: 2048 },
      loadReasoningCapabilities: load,
    });

    expect(load).not.toHaveBeenCalled();
  });

  it('does not load capabilities for a malformed override', async () => {
    const load = jest.fn(async () => ({ capabilities: {}, unavailable: [] as string[] }));

    const applied = await applyRequestReasoningOverride(makeReq(), {
      ...openRouter,
      reasoningOverride: { key: 'nope', value: 1 },
      loadReasoningCapabilities: load,
    });

    expect(applied).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });
});
