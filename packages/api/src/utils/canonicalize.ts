/**
 * Order-independent value canonicalization for identity hashing.
 */
export function canonicalize(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, seen)).filter((item) => item !== undefined);
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    throw new TypeError('Cannot canonicalize a value containing circular references');
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  /**
   * Null-prototype.
   */
  const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const item = canonicalize(record[key], seen);
    if (item !== undefined) {
      normalized[key] = item;
    }
  }
  seen.delete(value);
  return normalized;
}
