import {
  getInitialAgentSelection,
  getAvailableAgentSelection,
  getAvailableModelSelection,
} from './agentModelSelection';

describe('getAvailableModelSelection', () => {
  it('returns an empty value when a saved model is unavailable', () => {
    expect(getAvailableModelSelection('gpt-removed', ['gpt-4.1'])).toBe('');
  });
});

describe('getAvailableAgentSelection', () => {
  const providers = [
    { label: 'Anthropic', value: 'anthropic' },
    { label: 'Bedrock', value: 'bedrock' },
  ];
  const models = {
    anthropic: ['claude-sonnet-4'],
    bedrock: ['claude-sonnet-4', 'claude-haiku-3'],
  };

  it('keeps an available provider and model', () => {
    expect(
      getAvailableAgentSelection({
        provider: 'bedrock',
        model: 'claude-sonnet-4',
        providers,
        models,
      }),
    ).toEqual({ provider: 'bedrock', model: 'claude-sonnet-4' });
  });

  it('returns an empty selection when the provider is unavailable', () => {
    expect(
      getAvailableAgentSelection({
        provider: 'openAI',
        model: 'gpt-5',
        providers,
        models,
      }),
    ).toEqual({ provider: '', model: '' });
  });

  it('returns an empty selection when the provider has no model catalogue', () => {
    expect(
      getAvailableAgentSelection({
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        providers,
        models: { bedrock: models.bedrock },
      }),
    ).toEqual({ provider: '', model: '' });
  });

  it('keeps the provider but clears an unavailable model', () => {
    expect(
      getAvailableAgentSelection({
        provider: 'bedrock',
        model: 'claude-opus-3',
        providers,
        models,
      }),
    ).toEqual({ provider: 'bedrock', model: '' });
  });
});

describe('getInitialAgentSelection', () => {
  const provider = 'Custom Provider';
  const empty = { provider: '', model: '' };
  const models = { [provider]: ['first-model', 'remembered-model'] };

  it('defaults a new agent to the first model of the only provider', () => {
    expect(getInitialAgentSelection(empty, [provider], models)).toEqual({
      provider,
      model: 'first-model',
    });
  });

  it('keeps the remembered selection', () => {
    const stored = { provider, model: 'remembered-model' };
    expect(getInitialAgentSelection(stored, [provider], models)).toEqual(stored);
  });

  it('does not infer a sole provider from a partially loaded catalog', () => {
    expect(getInitialAgentSelection(empty, [provider, 'Other Provider'], models)).toEqual(empty);
  });

  it.each([undefined, []])('waits for a usable catalog for the only provider (%j)', (catalog) => {
    expect(getInitialAgentSelection(empty, [provider], { [provider]: catalog })).toEqual(empty);
  });
});
