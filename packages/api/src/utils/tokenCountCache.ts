/** Retain only a small working set per run counter, never a process-wide text cache. */
const MAX_ENTRIES = 512;
const MAX_CODE_UNITS = 4 * 1024 * 1024;

/** Reuse successful counts of identical text, including text on rebuilt message objects. */
export function cacheTokenCounts(
  count: (text: string) => number,
  {
    maxEntries = MAX_ENTRIES,
    maxCodeUnits = MAX_CODE_UNITS,
  }: { maxEntries?: number; maxCodeUnits?: number } = {},
): (text: string) => number {
  if (maxEntries === 0 || maxCodeUnits === 0) return count;
  const cache = new Map<string, number>();
  let size = 0;
  return (text) => {
    if (text.length > maxCodeUnits) return count(text);
    const cached = cache.get(text);
    if (cached !== undefined) {
      cache.delete(text);
      cache.set(text, cached);
      return cached;
    }
    const tokens = count(text);
    while (cache.size >= MAX_ENTRIES || size + text.length > maxCodeUnits) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
      size -= oldest.value.length;
    }
    cache.set(text, tokens);
    size += text.length;
    return tokens;
  };
}
