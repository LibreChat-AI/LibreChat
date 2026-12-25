import {
  isValidMemoryKey,
  MEMORY_KEY_REGEX,
  isMemoryFailureOutput,
  MEMORY_KEY_ERROR_MESSAGE,
} from './memory';

describe('isMemoryFailureOutput', () => {
  it.each([
    ['set_memory', 'Memory set for key "city" (3 tokens)', false],
    ['set_memory', 'Invalid key "town". Must be one of: city', true],
    ['set_memory', 'Failed to set memory for key "city"', true],
    ['delete_memory', 'Memory deleted for key "city"', false],
    ['delete_memory', 'Error deleting memory for key "city"', true],
    ['set_memory', ' ', false],
  ] as const)('%s: %s', (name, output, expected) => {
    expect(isMemoryFailureOutput(name, output)).toBe(expected);
  });
});

describe('memory key validation', () => {
  it.each([
    'preferences',
    'work_info',
    'pull_request_feature_final_status_v2',
    'k1',
    '2026_goals',
    '_leading_underscore_9',
    '0',
  ])('accepts valid key %j', (key) => {
    expect(isValidMemoryKey(key)).toBe(true);
    expect(MEMORY_KEY_REGEX.test(key)).toBe(true);
  });

  it.each([
    '',
    ' ',
    'myKey',
    'My_Key',
    'my key',
    'life-story',
    'key!',
    'path/key',
    'key.name',
    ' leading',
    'trailing ',
  ])('rejects invalid key %j', (key) => {
    expect(isValidMemoryKey(key)).toBe(false);
    expect(MEMORY_KEY_REGEX.test(key)).toBe(false);
  });

  it('describes the allowed character set in the shared error message', () => {
    expect(MEMORY_KEY_ERROR_MESSAGE).toBe(
      'Key must only contain lowercase letters, numbers, and underscores.',
    );
  });
});
