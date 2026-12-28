/** An argument that a tool wants to see in a header of the call as well (`x-mcp-header`). */
export interface HeaderParameter {
  header: string;
  path: string[];
}

const MARK = 'x-mcp-header';
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PLAIN_TEXT = /^[\t\x20-\x7e]+$/;
const ENCODED = /^=\?base64\?.*\?=$/;
const TYPES: ReadonlySet<unknown> = new Set(['string', 'integer', 'boolean']);
/** Their values are data of the schema, in which the mark means nothing. */
const DATA_KEYS: ReadonlySet<string> = new Set([MARK, 'const', 'default', 'enum', 'examples']);
/** Below them the server chose the keys, so a property may even be called like the mark. */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  'patternProperties',
  'dependentSchemas',
  'definitions',
  'properties',
  '$defs',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The arguments that go into headers too. `null` if a mark breaks the rules of the protocol: it
 * then says that the tool must not be offered, because its calls could not be sent as it asks.
 */
export function readHeaderParameters(inputSchema: unknown): HeaderParameter[] | null {
  const parameters: HeaderParameter[] = [];
  const names = new Set<string>();
  /** A schema without a path sits where the call has no single value for it, as in a list. */
  const open: { schema: unknown; path?: string[] }[] = [{ schema: inputSchema, path: [] }];

  for (let next = open.pop(); next; next = open.pop()) {
    const { schema, path } = next;
    if (Array.isArray(schema)) {
      for (const item of schema) open.push({ schema: item });
      continue;
    }
    if (!isRecord(schema)) continue;

    if (MARK in schema) {
      const header = schema[MARK];
      if (!path?.length || typeof header !== 'string' || !TOKEN.test(header)) return null;
      const name = header.toLowerCase();
      if (!TYPES.has(schema.type) || names.has(name)) return null;
      names.add(name);
      parameters.push({ header: `Mcp-Param-${header}`, path });
    }

    for (const [key, value] of Object.entries(schema)) {
      if (DATA_KEYS.has(key)) continue;
      if (!NAMED_KEYS.has(key) || !isRecord(value)) {
        open.push({ schema: value });
        continue;
      }
      for (const [name, child] of Object.entries(value)) {
        open.push({
          schema: child,
          path: key === 'properties' && path ? [...path, name] : undefined,
        });
      }
    }
  }
  return parameters;
}

function readText(args: unknown, path: string[]): string | undefined {
  let value = args;
  for (const name of path) {
    if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, name)) return undefined;
    value = value[name];
  }
  if (typeof value === 'string' || typeof value === 'boolean') return String(value);
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

/** What a header cannot carry as it is, such as line breaks and umlauts, goes in Base64. */
const encode = (text: string): string =>
  PLAIN_TEXT.test(text) && text === text.trim() && !ENCODED.test(text)
    ? text
    : `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;

/** The headers for one call. An argument that is missing or has another type gets none. */
export function toParameterHeaders(
  parameters: HeaderParameter[],
  args: unknown,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { header, path } of parameters) {
    const text = readText(args, path);
    if (text !== undefined) headers[header] = encode(text);
  }
  return headers;
}
