/** A unique index whose name was chosen, so its fields cannot be read from the name. */
export interface NamedIndex {
  name: string;
  fields: readonly string[];
}

const DUPLICATE_KEY = 11000;

/** The default name of an index joins each field and its direction: `user_1_createdAt_-1`. */
function fieldsOfName(name: string): string[] {
  if (name === '_id_') {
    return ['_id'];
  }
  const parts = name.split(/_-?1(?:_|$)/);
  return parts.pop() === '' ? parts : [];
}

/**
 * The fields of the unique index a duplicate-key error was raised by, in the order of the index.
 * Null for any other error, and empty when the error does not say which index it was.
 *
 * MongoDB sends the fields as `keyPattern`. Amazon DocumentDB sends only a message that ends in
 * the name of the index, so an index with a chosen name has to be listed in `named`.
 */
export function duplicateKeyFields(
  error: unknown,
  named: readonly NamedIndex[] = [],
): readonly string[] | null {
  const failure = error as {
    code?: unknown;
    keyPattern?: object | null;
    errmsg?: unknown;
    message?: unknown;
  } | null;
  if (failure?.code !== DUPLICATE_KEY) {
    return null;
  }
  if (failure.keyPattern != null) {
    return Object.keys(failure.keyPattern);
  }
  const text = failure.errmsg || failure.message;
  const name = typeof text === 'string' ? /\bindex:\s+(\S+)/.exec(text)?.[1] : undefined;
  if (name == null) {
    return [];
  }
  return named.find((index) => index.name === name)?.fields ?? fieldsOfName(name);
}
