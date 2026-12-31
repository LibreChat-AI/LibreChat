import type { TUserMemory } from 'librechat-data-provider';
import { getMemoryApiErrorMessage, getMemoryKeyError } from './memory';

const makeMemory = (overrides: Partial<TUserMemory> = {}): TUserMemory => ({
  key: 'preferences',
  value: 'Likes tea',
  updated_at: '2026-12-05T12:00:00.000Z',
  ...overrides,
});

describe('getMemoryKeyError', () => {
  it('accepts keys with lowercase letters, digits, and underscores', () => {
    expect(
      getMemoryKeyError({
        key: 'pull_request_feature_final_status_v2',
        memories: [],
      }),
    ).toBeNull();
  });

  it('rejects invalid characters on create and rename', () => {
    expect(getMemoryKeyError({ key: 'Invalid-Key' })).toBe('com_ui_memory_key_validation');
    expect(getMemoryKeyError({ key: 'myKey', originalKey: 'my_key' })).toBe(
      'com_ui_memory_key_validation',
    );
  });

  it('keeps an existing legacy key editable when unchanged, while validating renames', () => {
    expect(
      getMemoryKeyError({
        key: 'legacy-agent-key',
        originalKey: 'legacy-agent-key',
        memories: [makeMemory({ key: 'legacy-agent-key' })],
      }),
    ).toBeNull();

    expect(
      getMemoryKeyError({
        key: 'legacy-agent-key-2',
        originalKey: 'legacy-agent-key',
        memories: [makeMemory({ key: 'legacy-agent-key' })],
      }),
    ).toBe('com_ui_memory_key_validation');

    expect(
      getMemoryKeyError({
        key: 'legacy_agent_key_2',
        originalKey: 'legacy-agent-key',
        memories: [makeMemory({ key: 'legacy-agent-key' })],
      }),
    ).toBeNull();
  });

  it('detects duplicate keys within the same partition only', () => {
    const memories = [
      makeMemory({ key: 'status_v2' }),
      makeMemory({ key: 'agent_v2', agentId: 'agent-1' }),
    ];

    expect(getMemoryKeyError({ key: 'status_v2', memories })).toBe('com_ui_memory_key_exists');
    expect(getMemoryKeyError({ key: 'status_v2', memories, agentId: 'agent-1' })).toBeNull();
    expect(getMemoryKeyError({ key: 'agent_v2', memories, agentId: 'agent-1' })).toBe(
      'com_ui_memory_key_exists',
    );
  });
});

describe('getMemoryApiErrorMessage', () => {
  it('preserves an actionable server error', () => {
    const error = Object.assign(new Error('Request failed'), {
      response: { data: { error: 'Value exceeds the configured character limit.' } },
    });

    expect(getMemoryApiErrorMessage(error, 'Error')).toBe(
      'Value exceeds the configured character limit.',
    );

    const payloadTooLarge = Object.assign(new Error('Request failed with status code 413'), {
      response: {
        status: 413,
        data: { code: 'request_too_large', message: 'Request body is too large' },
      },
    });
    const localize = (key: string) => `localized:${key}`;

    expect(getMemoryApiErrorMessage(payloadTooLarge, 'Error', localize)).toBe(
      'localized:com_error_request_too_large',
    );
    expect(getMemoryApiErrorMessage(payloadTooLarge, 'Error')).toBe('Error');
  });

  it('falls back when the server does not provide an error', () => {
    expect(getMemoryApiErrorMessage(new Error('Request failed'), 'Error')).toBe('Error');
  });
});
