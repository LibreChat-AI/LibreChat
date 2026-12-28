/** A code environment's base URL as compared: without a trailing slash or its default port. */
export function normalizeCodeBaseURL(value = ''): string | null {
  try {
    return new URL(value.trim()).href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}
