import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec, TPreset } from 'librechat-data-provider';
import { resolvePresetSpec } from '../endpoints';

const modelSpecs = [
  {
    name: 'fast-chat',
    label: 'Fast Chat',
    preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-fast' },
  },
  {
    name: 'local-chat',
    label: 'Local Chat',
    preset: { endpoint: 'University [local]', model: 'local-model' },
  },
  {
    name: 'support',
    label: 'Support',
    preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent_support' },
  },
  {
    name: 'inferred-agent',
    label: 'Inferred Agent',
    preset: { agent_id: 'agent_inferred' },
  },
  {
    name: 'helper',
    label: 'Helper',
    preset: { endpoint: 'assistants', model: 'gpt-4o' },
  },
  {
    name: 'leftover-agent-id',
    label: 'Leftover Agent Id',
    preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-fast', agent_id: 'stale_agent' },
  },
] as TModelSpec[];

const preset = (fields: Partial<TPreset>): TPreset =>
  ({ presetId: 'p1', title: 'Saved', endpoint: EModelEndpoint.openAI, ...fields }) as TPreset;

describe('resolvePresetSpec', () => {
  it('keeps the spec a preset was saved from while it still serves the same model', () => {
    expect(resolvePresetSpec(preset({ spec: 'fast-chat', model: 'gpt-fast' }), modelSpecs)).toBe(
      'fast-chat',
    );
  });

  it('keeps a spec on a custom endpoint', () => {
    expect(
      resolvePresetSpec(
        preset({ spec: 'local-chat', endpoint: 'University [local]', model: 'local-model' }),
        modelSpecs,
      ),
    ).toBe('local-chat');
  });

  it('keeps an agent spec matched by agent id, including an inferred agents endpoint', () => {
    expect(
      resolvePresetSpec(
        preset({ spec: 'support', endpoint: EModelEndpoint.agents, agent_id: 'agent_support' }),
        modelSpecs,
      ),
    ).toBe('support');
    expect(
      resolvePresetSpec(
        preset({
          spec: 'inferred-agent',
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_inferred',
        }),
        modelSpecs,
      ),
    ).toBe('inferred-agent');
  });

  it('clears a spec for a retired endpoint even when the preset still matches', () => {
    expect(
      resolvePresetSpec(
        preset({ spec: 'helper', endpoint: 'assistants', model: 'gpt-4o' }),
        modelSpecs,
      ),
    ).toBeNull();
  });

  it('ignores a leftover agent id on a non-agent spec and matches by model', () => {
    expect(
      resolvePresetSpec(preset({ spec: 'leftover-agent-id', model: 'gpt-fast' }), modelSpecs),
    ).toBe('leftover-agent-id');
    expect(
      resolvePresetSpec(preset({ spec: 'leftover-agent-id', model: 'gpt-slow' }), modelSpecs),
    ).toBeNull();
  });

  it('clears a preset without a spec', () => {
    expect(resolvePresetSpec(preset({ model: 'gpt-fast' }), modelSpecs)).toBeNull();
    expect(resolvePresetSpec(preset({ spec: '', model: 'gpt-fast' }), modelSpecs)).toBeNull();
  });

  it('clears a spec that is no longer configured or not offered to the client', () => {
    expect(
      resolvePresetSpec(preset({ spec: 'removed', model: 'gpt-fast' }), modelSpecs),
    ).toBeNull();
    expect(
      resolvePresetSpec(preset({ spec: 'fast-chat', model: 'gpt-fast' }), undefined),
    ).toBeNull();
  });

  it('clears a spec that points at another endpoint', () => {
    expect(
      resolvePresetSpec(
        preset({ spec: 'fast-chat', endpoint: EModelEndpoint.anthropic, model: 'gpt-fast' }),
        modelSpecs,
      ),
    ).toBeNull();
  });

  it('clears a spec whose model or agent the preset no longer uses', () => {
    expect(
      resolvePresetSpec(preset({ spec: 'fast-chat', model: 'gpt-slow' }), modelSpecs),
    ).toBeNull();
    expect(
      resolvePresetSpec(
        preset({ spec: 'support', endpoint: EModelEndpoint.agents, agent_id: 'agent_other' }),
        modelSpecs,
      ),
    ).toBeNull();
  });
});
