import type { AgentInputs } from '@librechat/agents';
import { buildPromptCacheKey } from './promptCache';

describe('buildPromptCacheKey', () => {
  const searchTool = {
    name: 'search',
    description: 'Search the web',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  };
  const calculatorTool = {
    name: 'calculator',
    description: 'Compute arithmetic',
    parameters: { type: 'object', properties: { input: { type: 'string' } } },
  };

  type InputOverrides = Record<string, unknown> & { clientOptions?: Record<string, unknown> };

  /** A finished input as `createRun` hands it to the key: first-party, per-user scope. */
  const key = (overrides: InputOverrides = {}) => {
    const { clientOptions, ...rest } = overrides;
    return buildPromptCacheKey({
      agentId: 'agent-1',
      provider: 'openAI',
      instructions: 'You are a helpful assistant.',
      toolDefinitions: [searchTool, calculatorTool],
      ...rest,
      clientOptions: { model: 'gpt-5.6', promptCacheScopeId: 'user-a', ...clientOptions },
    } as unknown as AgentInputs);
  };

  it.each([
    ['memory and file context in the dynamic tail', { additional_instructions: 'Memory: brevity' }],
    ['the resolved conversation date', { conversation_instructions: 'Today is 2026-12-09.' }],
    ['tools this conversation discovered', { discoveredTools: ['search'] }],
    [
      'the conversation id in request headers',
      {
        clientOptions: { configuration: { defaultHeaders: { 'X-Conversation': 'abc-123' } } },
      },
    ],
    [
      'reasoning effort and sampling',
      {
        clientOptions: { temperature: 0.2, modelKwargs: { reasoning: { effort: 'high' } } },
      },
    ],
  ])('names one key across conversations that differ in %s', (_label, change) => {
    expect(key(change)).toBe(key());
  });

  it.each([
    ['instructions', { instructions: 'You are a terse assistant.' }],
    ['tool schemas', { toolDefinitions: [searchTool] }],
    ['tool order', { toolDefinitions: [calculatorTool, searchTool] }],
    ['wire model', { clientOptions: { model: 'gpt-5.6-terra' } }],
    ['API mode', { clientOptions: { useResponsesApi: true } }],
    ['always-applied skill text', { clientOptions: { promptCacheStableInstructions: 'skill v2' } }],
  ])('names a new key when the %s changes', (_label, change) => {
    expect(key(change)).not.toBe(key());
  });

  it('ignores the key order a tool schema was serialized in', () => {
    const reordered = {
      parameters: { properties: { query: { type: 'string' } }, type: 'object' },
      description: 'Search the web',
      name: 'search',
    };
    expect(key({ toolDefinitions: [reordered, calculatorTool] })).toBe(key());
  });

  it('partitions per user by default and shares one entry when opted in', () => {
    const user = (promptCacheScopeId: string, promptCacheScope?: string) =>
      key({ clientOptions: { promptCacheScopeId, promptCacheScope } });
    expect(user('user-a')).not.toBe(user('user-b'));
    expect(user('user-a', 'shared')).toBe(user('user-b', 'shared'));
  });

  it('never shares a key across tenants, even in the shared scope', () => {
    const tenant = (promptCacheTenantId: string) =>
      key({ clientOptions: { promptCacheScope: 'shared', promptCacheTenantId } });
    expect(tenant('acme')).not.toBe(tenant('globex'));
  });

  it('keeps the user id out of the key', () => {
    expect(key({ clientOptions: { promptCacheScopeId: 'user-a' } })).not.toContain('user-a');
  });

  it('normalizes toolDispatch across equivalent forms and keeps mid-conversation tool changes on one key', () => {
    expect(key({ toolDispatch: false })).toBe(key());
    const dispatched = key({ toolDispatch: true });
    expect(dispatched).not.toBe(key());
    expect(key({ toolDispatch: {} })).toBe(dispatched);
    expect(key({ toolDispatch: { canDispatch: () => true } })).toBe(dispatched);

    const lateTool = {
      name: 'weather',
      description: 'Look up weather',
      defer_loading: true,
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    };
    const midConversation = key({
      toolDispatch: { canDispatch: (name: string) => name === 'weather' },
      toolDefinitions: [
        { ...searchTool, disabled: { reason: 'switched off' } },
        calculatorTool,
        lateTool,
      ],
    });
    expect(midConversation).toBe(dispatched);
  });
});
