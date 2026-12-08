export const MEMORY_KEY_REGEX = /^[a-z0-9_]+$/;

export const MEMORY_KEY_ERROR_MESSAGE =
  'Key must only contain lowercase letters, numbers, and underscores.';

export function isValidMemoryKey(key: string): boolean {
  return MEMORY_KEY_REGEX.test(key);
}
