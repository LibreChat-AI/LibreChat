import {
  replaysSignedReasoning,
  getReasoningReplayTarget,
  callsAnthropicMessagesApi,
  getReasoningReplayFormatOptions,
} from './reasoningReplay';
import { getLLMConfig as getAnthropicLLMConfig } from '~/endpoints/anthropic/llm';

const ON = { endpoints: { agents: { promptCache: { stableContext: true } } } };

describe('signed reasoning replay', () => {
  it('enables replay only for Anthropic Messages API and Bedrock Claude under stableContext', () => {
    expect(replaysSignedReasoning(ON, 'anthropic', 'claude-test')).toBe(true);
    expect(replaysSignedReasoning(ON, 'bedrock', 'us.anthropic.Claude-test-v1:0')).toBe(true);
    expect(replaysSignedReasoning({}, 'anthropic', 'claude-test')).toBe(false);
    expect(replaysSignedReasoning(undefined, 'bedrock', 'us.anthropic.claude-test-v1:0')).toBe(
      false,
    );
    expect(replaysSignedReasoning(ON, 'bedrock', 'deepseek.r1-v1:0')).toBe(false);
    expect(replaysSignedReasoning(ON, 'openAI', 'gpt-5')).toBe(false);
  });

  it('resolves model, modelName alias, proxy vs Vertex AI, and format options consistently', () => {
    expect(
      getReasoningReplayFormatOptions(ON, {
        provider: 'anthropic',
        model_parameters: {
          model: 'claude-test',
          clientOptions: { baseURL: 'https://proxy.test' },
        },
      }),
    ).toEqual({ replayProviderReasoning: { provider: 'anthropic', model: 'claude-test' } });
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'bedrock',
        model_parameters: { modelName: 'us.anthropic.claude-test-v1:0' },
      }),
    ).toEqual({ provider: 'bedrock', model: 'us.anthropic.claude-test-v1:0' });
    expect(
      getReasoningReplayTarget(ON, {
        provider: 'anthropic',
        model_parameters: { model: 'claude-test', createClient: () => ({}) },
      }),
    ).toBeUndefined();
    expect(callsAnthropicMessagesApi({ createClient: () => ({}) })).toBe(false);
    expect(
      callsAnthropicMessagesApi(
        getAnthropicLLMConfig('user-bearer-key', {
          modelOptions: { model: 'claude-test' },
          reverseProxyUrl: 'https://gateway.example.com',
          bearerAuth: true,
        }).llmConfig,
      ),
    ).toBe(true);
    expect(
      getReasoningReplayFormatOptions(
        {},
        { provider: 'anthropic', model_parameters: { model: 'claude-test' } },
      ),
    ).toEqual({});
  });

  it.each([['clientOptions'], ['thinking']])(
    'does not replay when dropParams removes %s, which replayed blocks need',
    (param) => {
      const replayTarget = (dropParams?: string[]) =>
        getReasoningReplayTarget(ON, {
          provider: 'anthropic',
          model_parameters: getAnthropicLLMConfig('test-key', {
            modelOptions: { model: 'claude-opus-5-6' },
            reverseProxyUrl: 'https://proxy.test',
            dropParams,
          }).llmConfig,
        });

      expect(replayTarget()).toEqual({ provider: 'anthropic', model: 'claude-opus-5-6' });
      expect(replayTarget([param])).toBeUndefined();
    },
  );
});
