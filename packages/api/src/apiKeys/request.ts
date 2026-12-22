/** Far above real names: endpoint names from librechat.yaml and the labels people give their keys. */
export const MAX_KEY_NAME_LENGTH = 1000;
/** Far above real values: the largest are JSON holding a service account or session tokens. */
export const MAX_KEY_VALUE_LENGTH = 100_000;

export type UserKeyRequest = {
  name: string;
  value: string;
  /** Passed on as sent; absent, null or empty means the key does not expire. */
  expiresAt?: Date | null;
};

export type ParsedUserKeyRequest =
  | { ok: true; value: UserKeyRequest }
  | { ok: false; error: { message: string } };

/** Whether a sent expiry is absent or names a date. */
export function isValidExpiry(expiresAt: unknown): boolean {
  if (expiresAt == null || expiresAt === '') return true;
  if (typeof expiresAt !== 'string' && typeof expiresAt !== 'number') return false;
  return !Number.isNaN(new Date(expiresAt).getTime());
}

/** Checks the types, lengths and date of a user key before it is encrypted and stored. */
export function parseUserKeyRequest(body: unknown): ParsedUserKeyRequest {
  const refuse = (message: string) => ({ ok: false as const, error: { message } });
  if (body == null || typeof body !== 'object') {
    return refuse('Invalid request body.');
  }
  const { name, value, expiresAt } = body as Record<string, unknown>;
  if (typeof name !== 'string' || name === '' || name.length > MAX_KEY_NAME_LENGTH) {
    return refuse(`name must be a string of 1 to ${MAX_KEY_NAME_LENGTH} characters`);
  }
  if (typeof value !== 'string' || value.length > MAX_KEY_VALUE_LENGTH) {
    return refuse(`value must be a string of at most ${MAX_KEY_VALUE_LENGTH} characters`);
  }
  if (!isValidExpiry(expiresAt)) {
    return refuse('expiresAt must be a valid date');
  }
  return { ok: true, value: { name, value, expiresAt: expiresAt as Date | null | undefined } };
}
