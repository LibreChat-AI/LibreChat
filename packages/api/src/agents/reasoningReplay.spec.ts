import {
  replaysSignedReasoning,
  getReasoningReplayTarget,
  callsAnthropicMessagesApi,
  getReasoningReplayFormatOptions,
} from './reasoningReplay';

const ON = { endpoints: { agents: { promptCache: { stableContext: true } } } };

describe('signed reasoning replay', () => {
  it.each([
    ['anthropic', 'claude-test'],
    ['bedrock', 'us.anthropic.claude-test-v1:0'],
  ])('applies to %s with stableContext only', (provider, model) => {
    expect(replaysSignedReasoning(ON, provider, model)).toBe(true);
    expect(replaysSignedReasoning({}, provider, model)).toBe(false);
    expect(replaysSignedReasoning(undefined, provider, model)).toBe(false);
  });

  it.each(['deepseek.r1-v1:0', 'openai.gpt-oss-120b-1:0', undefined])(
    'does not apply to the Bedrock model %s, which does not sign its reasoning',
    (model) => {
      expect(replaysSignedReasoning(ON, 'bedrock', model)).toBe(false);
    },
  );

  it.each(['openAI', 'azureOpenAI', 'google', 'openrouter', undefined, null])(
    'does not apply to %s',
    (provider) => {
      expect(replaysSignedReasoning(ON, provider)).toBe(false);
    },
  );

  it('names the model the run serves, through the modelName alias too', () => {
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'anthropic',
        model: 'agent-model',
        model_parameters: { model: 'claude-test' },
      }),
    ).toEqual({ provider: 'anthropic', model: 'claude-test' });
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'anthropic',
        model: 'agent-model',
        model_parameters: { modelName: 'alias-model' },
      }),
    ).toEqual({ provider: 'anthropic', model: 'alias-model' });
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'bedrock',
        model_parameters: { model: 'us.anthropic.claude-test-v1:0' },
      }),
    ).toEqual({ provider: 'bedrock', model: 'us.anthropic.claude-test-v1:0' });
    expect(
      getReasoningReplayTarget(ON, { provider: 'bedrock', model_parameters: { model: 'm' } }),
    ).toBeUndefined();
    expect(getReasoningReplayTarget(ON, { provider: 'anthropic' })).toBeUndefined();
  });

  it('adds the replay format option only when signed reasoning is replayed', () => {
    const agent = { provider: 'anthropic', model_parameters: { model: 'claude-test' } };
    expect(getReasoningReplayFormatOptions(ON, agent)).toEqual({
      replayProviderReasoning: { provider: 'anthropic', model: 'claude-test' },
    });
    expect(getReasoningReplayFormatOptions({}, agent)).toEqual({});
  });

  it('names no target for Anthropic on Vertex AI, like the capture gate in createRun', () => {
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'anthropic',
        model_parameters: { model: 'claude-test', createClient: () => ({}) },
      }),
    ).toBeUndefined();
  });

  it('counts any client of the Anthropic Messages API, also behind a proxy, but not Vertex AI', () => {
    expect(callsAnthropicMessagesApi({ model: 'claude-test', clientOptions: {} })).toBe(true);
    expect(callsAnthropicMessagesApi(undefined)).toBe(true);
    expect(callsAnthropicMessagesApi({ clientOptions: { baseURL: 'https://proxy.test' } })).toBe(
      true,
    );
    expect(callsAnthropicMessagesApi({ anthropicApiUrl: 'https://proxy.test' })).toBe(true);
    expect(callsAnthropicMessagesApi({ createClient: () => ({}) })).toBe(false);
  });
});
