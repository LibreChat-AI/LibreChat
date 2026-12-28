/** Display attributes may contain several values. Never coerce objects or IDs to text. */
export function profileText(value: unknown, separator = ' '): string {
  if (Array.isArray(value)) {
    return value.filter((part) => typeof part === 'string' && part.trim()).join(separator);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value : '';
}

export function profileEmail(value: unknown): value is string {
  // Validate the shape the user schema requires without rewriting an existing lookup key.
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}
