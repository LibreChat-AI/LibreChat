import type { TModelSpec } from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import { resolvePinnedRows } from '../PinnedItems';

const endpoint = (value: string, models: string[]): Endpoint =>
  ({ value, label: value, hasModels: true, models: models.map((name) => ({ name })) }) as Endpoint;

describe('resolvePinnedRows', () => {
  it('keeps pin order and leaves out pins this picker cannot offer', () => {
    const endpoints = [endpoint('anthropic', ['claude-sonnet']), endpoint('agents', ['agent_1'])];
    const specs = [{ name: 'quick', label: 'Quick', preset: {} } as TModelSpec];

    const rows = resolvePinnedRows(
      [
        { agentId: 'agent_1' },
        { model: 'gone-model', endpoint: 'anthropic' },
        { spec: 'quick' },
        { model: 'gpt-4o', endpoint: 'openAI' },
        { model: 'claude-sonnet', endpoint: 'anthropic' },
        { agentId: 'agent_removed' },
      ],
      endpoints,
      specs,
    );

    expect(rows.map((row) => row.key)).toEqual([
      'agent-agent_1',
      'spec-quick',
      'model-anthropic-claude-sonnet',
    ]);
  });
});
