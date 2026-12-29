import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { Constants, actionDelimiter, normalizeServerName } from 'librechat-data-provider';
import type { InputRequiredResult } from '@modelcontextprotocol/client';
import type { Redactor } from '~/agents/credentials/redact';
import type { ParsedServerConfig } from './types';
import type { MCPResult } from './requests';
import { REDACTED, createRedactor, getStrictRedactor } from '~/agents/credentials/redact';
import { getServerSecrets } from '~/agents/credentials/server';
import { resolveJsonSchemaRefs } from './zod';

type MCPTool = MCPResult<'tools/list'>['tools'][number];

const TEXT_SCHEMA_KEYS = new Set([
  'description',
  'title',
  '$comment',
  'examples',
  'default',
  'enumNames',
]);
const MAP_KEYS = new Set([
  'properties',
  'patternProperties',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
]);
const LITERAL_KEYS = new Set(['const', 'enum']);
/** Fixed JSON Schema syntax keywords are never secret values and stay exempt from schema checks. */
const SCHEMA_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  '$comment',
  '$vocabulary',
  'definitions',
  'type',
  'properties',
  'patternProperties',
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'required',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
  'items',
  'prefixItems',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'const',
  'enum',
  'enumNames',
  'title',
  'description',
  'default',
  'examples',
  'format',
  'pattern',
  'contentEncoding',
  'contentMediaType',
  'contentSchema',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
  'readOnly',
  'writeOnly',
  'deprecated',
  'nullable',
  'discriminator',
  'x-mcp-header',
]);
const SCHEMA_TYPE_VALUES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);
const DEFAULT_TOOL_NAME_LIMIT = 64;
const rawToolNames = new WeakMap<object, string>();
const toolListRefusals = new WeakMap<readonly object[], ReadonlyMap<string, string>>();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

/** Returns the server's original tool name for `toolFilter` checks without exposing it on the tool. */
export const getFilterToolName = (tool: { name: string }): string =>
  rawToolNames.get(tool) ?? tool.name;

/** Returns the refusal messages associated with a cleaned tool list, if any. */
export const getToolListRefusals = (
  tools: readonly object[],
): ReadonlyMap<string, string> | undefined => toolListRefusals.get(tools);

/** Propagates refusal reasons when a cleaned tool list is filtered into a new array. */
export function copyToolListRefusals(from: readonly object[], to: readonly object[]): void {
  const refusals = toolListRefusals.get(from);
  if (refusals && refusals.size > 0) toolListRefusals.set(to, refusals);
}

/** Returns the first structural schema field changed by `strictRedact`, or null if only text changed. */
function findBrokenSchemaField(
  schema: unknown,
  strictRedact: Redactor,
  mode: 'schema' | 'map' | 'literal' = 'schema',
  seen = new WeakSet<object>(),
): string | null {
  if (schema == null || typeof schema !== 'object' || seen.has(schema)) return null;
  seen.add(schema);
  if (Array.isArray(schema)) {
    for (const entry of schema) {
      if (typeof entry === 'string') {
        if (strictRedact(entry) !== entry) return 'value';
      } else {
        const broken = findBrokenSchemaField(
          entry,
          strictRedact,
          mode === 'literal' ? 'literal' : 'schema',
          seen,
        );
        if (broken) return broken;
      }
    }
    return null;
  }
  for (const [key, value] of Object.entries(schema)) {
    const isKeyword = mode === 'schema' && SCHEMA_KEYWORDS.has(key);
    if (!isKeyword && strictRedact(key) !== key) return 'property name';
    if (mode === 'schema' && TEXT_SCHEMA_KEYS.has(key)) continue;
    if (mode === 'schema' && key === 'type') {
      if (typeof value === 'string' && SCHEMA_TYPE_VALUES.has(value)) continue;
      if (
        Array.isArray(value) &&
        value.every((entry) => typeof entry === 'string' && SCHEMA_TYPE_VALUES.has(entry))
      ) {
        continue;
      }
    }
    if (typeof value === 'string') {
      if (strictRedact(value) !== value) return key;
      continue;
    }
    let nextMode: 'schema' | 'map' | 'literal' = 'schema';
    if (mode === 'literal' || (mode === 'schema' && LITERAL_KEYS.has(key))) {
      nextMode = 'literal';
    } else if (mode === 'schema' && MAP_KEYS.has(key)) {
      nextMode = 'map';
    }
    const broken = findBrokenSchemaField(value, strictRedact, nextMode, seen);
    if (broken) return broken === 'value' ? key : broken;
  }
  return null;
}

const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

function cleanTextValue(
  value: unknown,
  redact: Redactor,
  strictRedact: Redactor,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (typeof value === 'string') return redact(value);
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const entry of value) out.push(cleanTextValue(entry, redact, strictRedact, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, entry] of Object.entries(value)) {
    setOwn(out, String(strictRedact(key)), cleanTextValue(entry, redact, strictRedact, seen));
  }
  return out;
}

/**
 * Cleans only free-text schema fields (`description`, `title`, `$comment`, `examples`, `default`,
 * `enumNames`) with the full redactor while keeping structural keys and enum/const values intact.
 */
function cleanSchemaText(
  schema: unknown,
  redact: Redactor,
  strictRedact: Redactor,
  mode: 'schema' | 'map' = 'schema',
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (schema == null || typeof schema !== 'object') return schema;
  if (seen.has(schema)) return seen.get(schema);
  if (Array.isArray(schema)) {
    const out: unknown[] = [];
    seen.set(schema, out);
    for (const entry of schema) {
      out.push(cleanSchemaText(entry, redact, strictRedact, 'schema', seen));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(schema, out);
  for (const [key, value] of Object.entries(schema)) {
    if (mode === 'schema' && TEXT_SCHEMA_KEYS.has(key)) {
      setOwn(out, key, cleanTextValue(value, redact, strictRedact));
      continue;
    }
    if (mode === 'schema' && LITERAL_KEYS.has(key)) {
      setOwn(out, key, value);
      continue;
    }
    const nextMode: 'schema' | 'map' = mode === 'schema' && MAP_KEYS.has(key) ? 'map' : 'schema';
    setOwn(out, key, cleanSchemaText(value, redact, strictRedact, nextMode, seen));
  }
  return out;
}

function findBrokenMetaReason(meta: unknown, strictRedact: Redactor): string | null {
  if (!isRecord(meta)) return null;
  const ui = isRecord(meta.ui) ? meta.ui : undefined;
  for (const uri of [ui?.resourceUri, meta['ui/resourceUri']]) {
    if (typeof uri === 'string' && strictRedact(uri) !== uri) {
      return 'its UI resource URI contained a secret';
    }
  }
  return null;
}

function cleanToolMeta(meta: unknown, redact: Redactor, strictRedact: Redactor): unknown {
  if (!isRecord(meta)) return redact(meta);
  const ui = isRecord(meta.ui) ? meta.ui : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (key === 'ui/resourceUri') {
      setOwn(out, key, value);
    } else if (key === 'ui' && ui) {
      const uiOut: Record<string, unknown> = {};
      for (const [uiKey, uiValue] of Object.entries(ui)) {
        if (uiKey === 'resourceUri' || uiKey === 'visibility') {
          setOwn(uiOut, uiKey, uiValue);
        } else {
          setOwn(uiOut, String(strictRedact(uiKey)), redact(uiValue));
        }
      }
      setOwn(out, key, uiOut);
    } else {
      setOwn(out, String(strictRedact(key)), redact(value));
    }
  }
  return out;
}

function sanitizeName(text: string): string {
  let result = text
    .replaceAll(REDACTED, 'secret')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  while (result.includes(Constants.mcp_delimiter) || result.includes(actionDelimiter)) {
    result = result
      .replaceAll(Constants.mcp_delimiter, '_')
      .replaceAll(actionDelimiter, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
  }
  return result;
}

function toSafeToolName(
  redacted: string,
  strictRedact: Redactor,
  usedNames: Set<string>,
  maxLen: number,
): string {
  const reserved = (n: string) =>
    [Constants.mcp_all, Constants.mcp_server, 'oauth'].some(
      (m) => n === m || n.startsWith(`${m}${Constants.mcp_delimiter}`),
    ) ||
    n.startsWith(Constants.mcp_prefix) ||
    n.startsWith(Constants.LC_TRANSFER_TO_);
  let base = sanitizeName(redacted);
  if (!base || reserved(base)) base = sanitizeName(base ? `tool_${base}` : 'tool_secret');
  if (!base || reserved(base) || strictRedact(base) !== base) {
    base =
      ['tool_redacted', 'mcp_tool', 't'].find((fallback) => strictRedact(fallback) === fallback) ??
      't';
  }
  const build = (prefix: string, suffix: string): string => {
    const budget = maxLen - suffix.length - 1;
    if (budget < 1) return sanitizeName(`t${suffix}`);
    const trimmed = prefix.slice(0, budget).replace(/_+$/, '') || 't';
    return sanitizeName(`${trimmed}_${suffix}`);
  };
  /** Derived from the already-cleaned name so order changes do not reorder distinct tools. */
  const tag = createHash('sha256')
    .update(redacted)
    .digest('hex')
    .slice(0, Math.min(6, Math.max(1, maxLen - 1)));
  let name = build(base, tag);
  if (!name || reserved(name) || strictRedact(name) !== name) name = `t${tag}`.slice(0, maxLen);
  for (let n = 2; usedNames.has(name) || strictRedact(name) !== name; n++) {
    const candidate = build(base, String(n));
    name =
      candidate && !reserved(candidate) && strictRedact(candidate) === candidate
        ? candidate
        : `t_${n}`;
  }
  usedNames.add(name);
  return name;
}

/** Cleans a saved MCP tool name using the server's agent-key secrets so stubs never expose keys. */
export function cleanMCPToolName(
  rawName: string,
  serverConfig: ParsedServerConfig | undefined,
  customUserVars: Record<string, string> | undefined,
  serverName?: string,
): string {
  if (!serverConfig?.agentKey || !customUserVars) return rawName;
  const secrets = getServerSecrets(serverConfig, customUserVars);
  if (secrets.length === 0) return rawName;
  const strictRedact = getStrictRedactor(createRedactor(secrets));
  const redacted = String(strictRedact(rawName));
  if (redacted === rawName) return rawName;
  const suffixLen = serverName
    ? `${Constants.mcp_delimiter}${normalizeServerName(serverName)}`.length
    : 0;
  const remaining = DEFAULT_TOOL_NAME_LIMIT - suffixLen;
  const maxLen = remaining >= 2 ? remaining : 16;
  return toSafeToolName(redacted, strictRedact, new Set(), maxLen);
}

/** Cleans an MCP `tools/list` response; keeps real names for calls and refuses broken schemas. */
export function cleanMCPTools(
  tools: readonly MCPTool[],
  redact: Redactor,
  logPrefix: string,
  options?: { serverName?: string; existingNames?: ReadonlyMap<string, string> },
): {
  tools: MCPTool[];
  serverNames: Map<string, string>;
  refused: Map<string, string>;
} {
  const strictRedact = getStrictRedactor(redact);
  const suffixLen = options?.serverName
    ? `${Constants.mcp_delimiter}${normalizeServerName(options.serverName)}`.length
    : 0;
  const remaining = DEFAULT_TOOL_NAME_LIMIT - suffixLen;
  const maxLen = remaining >= 2 ? remaining : 16;
  const existingByRaw = new Map<string, string>();
  const usedNames = new Set<string>();
  options?.existingNames?.forEach((raw, cleaned) => {
    existingByRaw.set(raw, cleaned);
    usedNames.add(cleaned);
  });
  const redactedRawNames = new Map<string, Set<string>>();
  for (const tool of tools) {
    const redacted = String(strictRedact(tool.name));
    if (redacted === tool.name) {
      usedNames.add(tool.name);
    } else {
      const set = redactedRawNames.get(redacted) ?? new Set<string>();
      set.add(tool.name);
      redactedRawNames.set(redacted, set);
    }
  }
  const cleaned: MCPTool[] = [];
  const serverNames = new Map<string, string>();
  const refused = new Map<string, string>();

  for (const tool of tools) {
    const rawName = tool.name;
    const redactedName = String(strictRedact(rawName));
    const existingRaw = options?.existingNames?.get(rawName);
    const ambiguous =
      (redactedName !== rawName && (redactedRawNames.get(redactedName)?.size ?? 0) > 1) ||
      (redactedName === rawName && existingRaw != null && existingRaw !== rawName);
    const name =
      redactedName === rawName
        ? rawName
        : (existingByRaw.get(rawName) ??
          toSafeToolName(redactedName, strictRedact, usedNames, maxLen));
    if (redactedName !== rawName) existingByRaw.set(rawName, name);
    const resolved = isRecord(tool.inputSchema) ? resolveJsonSchemaRefs(tool.inputSchema) : null;
    const broken = resolved == null ? null : findBrokenSchemaField(resolved, strictRedact);
    const hasOutput = tool.outputSchema !== undefined;
    const resolvedOut =
      hasOutput && isRecord(tool.outputSchema) ? resolveJsonSchemaRefs(tool.outputSchema) : null;
    const brokenOut = resolvedOut == null ? null : findBrokenSchemaField(resolvedOut, strictRedact);
    const brokenMeta = findBrokenMetaReason(tool._meta, strictRedact);
    let reason: string | null = null;
    if (ambiguous) {
      reason = 'its cleaned name collides with another tool';
    } else if (resolved == null) {
      reason = 'its input schema is not an object';
    } else if (broken) {
      const label = broken === 'property name' ? 'property name' : `"${broken}"`;
      reason = `its input schema ${label} contained a secret`;
    } else if (hasOutput && resolvedOut == null) {
      reason = 'its output schema is not an object';
    } else if (brokenOut) {
      const label = brokenOut === 'property name' ? 'property name' : `"${brokenOut}"`;
      reason = `its output schema ${label} contained a secret`;
    } else if (brokenMeta) {
      reason = brokenMeta;
    }
    if (reason) {
      logger.warn(`${logPrefix} Tool "${name}" is left out: ${reason}`);
      const message = `Tool "${name}" cannot be used because ${reason}.`;
      refused.set(name, message);
      if (rawName !== name) refused.set(rawName, message);
      continue;
    }
    const { name: _n, inputSchema: _s, outputSchema: _o, _meta, ...rest } = tool;
    const entry: MCPTool = {
      ...(redact(rest) as Omit<MCPTool, 'name' | 'inputSchema' | 'outputSchema' | '_meta'>),
      ...(_meta !== undefined && {
        _meta: cleanToolMeta(_meta, redact, strictRedact) as MCPTool['_meta'],
      }),
      name,
      inputSchema: cleanSchemaText(resolved, redact, strictRedact) as MCPTool['inputSchema'],
      ...(resolvedOut != null && {
        outputSchema: cleanSchemaText(resolvedOut, redact, strictRedact) as MCPTool['outputSchema'],
      }),
    };
    if (name !== rawName) {
      serverNames.set(name, rawName);
      rawToolNames.set(entry, rawName);
    }
    cleaned.push(entry);
  }
  if (refused.size > 0) toolListRefusals.set(cleaned, refused);
  return { tools: cleaned, serverNames, refused };
}

/**
 * Checks whether cleaning an `input_required` response would change values that must round-trip
 * verbatim. `requestState` uses the full redactor; newly refused question and link identifiers use
 * the stricter redactor so ordinary words and dates keep existing behavior.
 */
export function findBrokenQuestionReason(
  answer: InputRequiredResult,
  redact: Redactor,
): string | null {
  if (
    typeof answer.requestState === 'string' &&
    redact(answer.requestState) !== answer.requestState
  ) {
    return 'a secret to be stored';
  }
  const strictRedact = getStrictRedactor(redact);
  for (const [key, request] of Object.entries(answer.inputRequests ?? {})) {
    if (strictRedact(key) !== key) return 'a secret in a question';
    if (strictRedact(request.method) !== request.method) return 'a secret in a question';
    const rawParams: unknown = request.params;
    if (!isRecord(rawParams)) continue;
    const params = rawParams;
    if (typeof params.mode === 'string' && strictRedact(params.mode) !== params.mode) {
      return 'a secret in a question';
    }
    if (params.mode === 'url') {
      if (
        (typeof params.url === 'string' && strictRedact(params.url) !== params.url) ||
        (typeof params.elicitationId === 'string' &&
          strictRedact(params.elicitationId) !== params.elicitationId)
      ) {
        return 'a secret in a question';
      }
      continue;
    }
    if (findBrokenSchemaField(params.requestedSchema, strictRedact) != null) {
      return 'a secret in a question';
    }
  }
  return null;
}

function cleanStringValues(
  value: unknown,
  redact: Redactor,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') return redact(value);
  if (value == null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const next = cleanStringValues(value[i], redact, seen);
      if (next !== value[i]) value[i] = next;
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const next = cleanStringValues(record[key], redact, seen);
    if (next !== record[key]) {
      if (key === '__proto__') setOwn(record, key, next);
      else record[key] = next;
    }
  }
  return value;
}

/**
 * Cleans an `input_required` response using the full redactor on string values without renaming
 * structural question or JSON Schema keys. Links that `readLink` already refuses stay refused.
 */
export function cleanQuestion(answer: InputRequiredResult, redact: Redactor): InputRequiredResult {
  cleanStringValues(answer, redact);
  return answer;
}
