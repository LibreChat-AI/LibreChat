import type { IncomingMessage } from 'node:http';

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** The value under a path of keys and indexes, or undefined where the path ends. */
export function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (Array.isArray(current) && typeof key === 'number') current = current.at(key);
    else if (isRecord(current) && typeof key === 'string') current = current[key];
    else return undefined;
  }
  return current;
}

/** As `at`, for a value that must be a non-empty string. */
export function text(value: unknown, ...path: (string | number)[]): string {
  const found = at(value, ...path);
  if (typeof found !== 'string' || found === '')
    throw new Error(`No text at ${path.join('.')} in ${JSON.stringify(value)?.slice(0, 600)}`);
  return found;
}

export function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function readBody(req: IncomingMessage): Promise<string> {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) raw += chunk;
  return raw;
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  return raw ? parse(raw) : undefined;
}
