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

// Use the same per-tool depth and work ceilings as MCP argument schema analysis.
const MAX_SCHEMA_WORK = 10_000;
const MAX_SCHEMA_DEPTH = 64;

/**
 * The arguments that go into headers too. A malformed or oversized schema is refused: until
 * the traversal succeeds we cannot tell which headers are required for a call.
 */
export function readHeaderParameters(inputSchema: unknown): HeaderParameter[] | null {
  const parameters: HeaderParameter[] = [];
  const names = new Set<string>();
  const path: string[] = [];
  let remaining = MAX_SCHEMA_WORK;

  function visit(schema: unknown, depth: number, hasPath: boolean): boolean {
    if (depth > MAX_SCHEMA_DEPTH || --remaining < 0) return false;

    if (Array.isArray(schema)) {
      for (const child of schema) {
        if (!visit(child, depth + 1, false)) return false;
      }
      return true;
    }
    if (!isRecord(schema)) return true;

    if (Object.prototype.hasOwnProperty.call(schema, MARK)) {
      const header = schema[MARK];
      if (!hasPath || path.length === 0 || typeof header !== 'string' || !TOKEN.test(header)) {
        return false;
      }
      const name = header.toLowerCase();
      if (!TYPES.has(schema.type) || names.has(name)) return false;
      names.add(name);
      parameters.push({ header: `Mcp-Param-${header}`, path: [...path] });
    }

    for (const key in schema) {
      if (!Object.prototype.hasOwnProperty.call(schema, key)) continue;
      if (--remaining < 0) return false;
      if (DATA_KEYS.has(key)) continue;
      const value = schema[key];
      if (!NAMED_KEYS.has(key) || !isRecord(value)) {
        if (!visit(value, depth + 1, false)) return false;
        continue;
      }
      const childHasPath = hasPath && key === 'properties';
      for (const name in value) {
        if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
        if (childHasPath) path.push(name);
        const accepted = visit(value[name], depth + 1, childHasPath);
        if (childHasPath) path.pop();
        if (!accepted) return false;
      }
    }
    return true;
  }

  return visit(inputSchema, 0, true) ? parameters : null;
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
