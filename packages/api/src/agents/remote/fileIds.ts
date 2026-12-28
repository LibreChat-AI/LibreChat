/** The ids of stored files that the parts of a message name. */
export function readPartFileIds(parts: readonly unknown[]): string[] {
  return parts.flatMap((part) => {
    if (part == null || typeof part !== 'object') return [];
    const source = 'file' in part && part.file ? part.file : part;
    const id = typeof source === 'object' && 'file_id' in source ? source.file_id : undefined;
    return typeof id === 'string' && id ? [id] : [];
  });
}
