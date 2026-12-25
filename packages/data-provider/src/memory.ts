export const MEMORY_KEY_REGEX = /^[a-z0-9_]+$/;

export const MEMORY_KEY_ERROR_MESSAGE =
  'Key must only contain lowercase letters, numbers, and underscores.';

export function isValidMemoryKey(key: string): boolean {
  return MEMORY_KEY_REGEX.test(key);
}

export type MemoryToolName = 'set_memory' | 'delete_memory';

export function isMemoryTool(name: string | undefined): name is MemoryToolName {
  return name === 'set_memory' || name === 'delete_memory';
}

/** The memory tools answer a failure with ordinary text, so anything but their success text is one. */
export function isMemoryFailureOutput(toolName: MemoryToolName, output: string): boolean {
  const trimmed = output.trim();
  if (!trimmed) {
    return false;
  }
  return toolName === 'set_memory'
    ? !/^(?:Memory set for key|Memory saved\b)/i.test(trimmed)
    : !/^Memory deleted(?: for key|\.)/i.test(trimmed);
}
