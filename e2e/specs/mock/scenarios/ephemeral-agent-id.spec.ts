import { expect, test } from '@playwright/test';
import {
  isEphemeralAgentId,
  stripAgentIdSuffix,
  encodeEphemeralAgentId,
  parseEphemeralAgentId,
} from 'librechat-data-provider';

test.describe('ephemeral agent ID round-trip', () => {
  test('underscores, colons, and escape-like sequences round-trip without colliding with separators @scenario:ephemeral-id-round-trip-preserves-underscores-and-colons', () => {
    const senders = ['my__bot', 'A___B', 'v2____3', '_1', 'trailing_', 'a:_b', '100%__50%5F%3A%25'];

    for (const sender of senders) {
      const id = encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o', sender });
      expect(isEphemeralAgentId(id)).toBe(true);
      expect(id).not.toContain(':');
      expect(id).not.toContain('____');
      expect(stripAgentIdSuffix(id)).toBe(id);
      expect(parseEphemeralAgentId(id)).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: undefined,
      });

      const indexed = encodeEphemeralAgentId({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: 1,
      });
      expect(stripAgentIdSuffix(indexed)).toBe(id);
      expect(parseEphemeralAgentId(indexed)).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        sender,
        index: 1,
      });
    }
  });

  test('already-stored legacy IDs keep decoding colons and literal percent sequences @scenario:ephemeral-id-preserves-legacy-stored-ids', () => {
    expect(parseEphemeralAgentId('custom__claude-3__opus___Label__With__Colons')).toEqual({
      endpoint: 'custom',
      model: 'claude-3:opus',
      sender: 'Label:With:Colons',
      index: undefined,
    });
    expect(parseEphemeralAgentId('openAI__gpt-4o___Literal %3A')).toEqual({
      endpoint: 'openAI',
      model: 'gpt-4o',
      sender: 'Literal %3A',
      index: undefined,
    });
    expect(parseEphemeralAgentId('custom%5Fep__model%3Av1___100%25 %5F %3A')).toEqual({
      endpoint: 'custom%5Fep',
      model: 'model%3Av1',
      sender: '100%25 %5F %3A',
      index: undefined,
    });
  });
});
