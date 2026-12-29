/** Display attributes may contain several values. Never coerce objects or IDs to text. */
export function profileText(value: unknown, separator = ' '): string {
  if (Array.isArray(value)) {
    return value.filter((part) => typeof part === 'string' && part.trim()).join(separator);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value : '';
}

/** The first value an attribute holds; a blank one counts as absent. */
export function first(value: unknown): unknown {
  const present = (item: unknown) =>
    item != null && (typeof item !== 'string' || item.trim() !== '');
  if (Array.isArray(value)) return value.find(present);
  return present(value) ? value : undefined;
}

export function profileEmail(value: unknown): value is string {
  // Validate the shape the user schema requires without rewriting an existing lookup key.
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

type GitHubEmail = { value?: unknown; primary?: boolean; verified?: boolean };

/** passport-github2 preserves verification only with allRawEmails, in provider order. */
export function getGitHubEmail(emails?: GitHubEmail[]): { email: string; emailVerified: boolean } {
  const primary = emails?.find((entry) => entry.primary === true);
  const email = profileEmail(primary?.value) ? primary.value : '';
  return { email, emailVerified: email !== '' && primary?.verified === true };
}
