import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { Constants, actionDelimiter, normalizeServerName } from 'librechat-data-provider';
import type { InputRequiredResult } from '@modelcontextprotocol/client';
import type { Redactor } from '~/agents/credentials/redact';
import type { MCPResult } from './requests';
import { REDACTED } from '~/agents/credentials/redact';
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
const MAP_KEYS = new Set(['properties', 'patternProperties', 'dependentSchemas', 'dependencies']);
const LITERAL_KEYS = new Set(['const', 'enum']);
const DEFAULT_TOOL_NAME_LIMIT = 64;
const rawToolNames = new WeakMap<object, string>();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

/** Returns the server's original tool name for `toolFilter` checks without exposing it on the tool. */
export const getFilterToolName = (tool: { name: string }): string =>
  rawToolNames.get(tool) ?? tool.name;

/** Returns the first structural schema field changed by `redact`, or null if only text changed. */
function findBrokenSchemaField(
  schema: unknown,
  redact: Redactor,
  mode: 'schema' | 'map' | 'literal' = 'schema',
  seen = new WeakSet<object>(),
): string | null {
  if (schema == null || typeof schema !== 'object' || seen.has(schema)) return null;
  seen.add(schema);
  if (Array.isArray(schema)) {
    for (const entry of schema) {
      if (typeof entry === 'string') {
        if (redact(entry) !== entry) return 'value';
      } else {
        const broken = findBrokenSchemaField(
          entry,
          redact,
          mode === 'literal' ? 'literal' : 'schema',
          seen,
        );
        if (broken) return broken;
      }
    }
    return null;
  }
  for (const [key, value] of Object.entries(schema)) {
    if (redact(key) !== key) return 'property name';
    if (mode === 'schema' && TEXT_SCHEMA_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      if (redact(value) !== value) return key;
      continue;
    }
    let nextMode: 'schema' | 'map' | 'literal' = 'schema';
    if (mode === 'literal' || (mode === 'schema' && LITERAL_KEYS.has(key))) {
      nextMode = 'literal';
    } else if (mode === 'schema' && MAP_KEYS.has(key)) {
      nextMode = 'map';
    }
    const broken = findBrokenSchemaField(value, redact, nextMode, seen);
    if (broken) return broken === 'value' ? key : broken;
  }
  return null;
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
  redact: Redactor,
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
  if (!base || reserved(base) || redact(base) !== base) {
    base =
      ['tool_redacted', 'mcp_tool', 't'].find((fallback) => redact(fallback) === fallback) ?? 't';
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
  if (!name || reserved(name) || redact(name) !== name) name = `t${tag}`.slice(0, maxLen);
  for (let n = 2; usedNames.has(name) || redact(name) !== name; n++) {
    const candidate = build(base, String(n));
    name =
      candidate && !reserved(candidate) && redact(candidate) === candidate ? candidate : `t_${n}`;
  }
  usedNames.add(name);
  return name;
}

/** Cleans an MCP `tools/list` response; keeps real names for calls and refuses broken schemas. */
export function cleanMCPTools(
  tools: readonly MCPTool[],
  redact: Redactor,
  logPrefix: string,
  options?: { serverName?: string; existingNames?: ReadonlyMap<string, string> },
) {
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
    const redacted = String(redact(tool.name));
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
    const redactedName = String(redact(rawName));
    const existingRaw = options?.existingNames?.get(rawName);
    const ambiguous =
      (redactedName !== rawName && (redactedRawNames.get(redactedName)?.size ?? 0) > 1) ||
      (redactedName === rawName && existingRaw != null && existingRaw !== rawName);
    const name =
      redactedName === rawName
        ? rawName
        : (existingByRaw.get(rawName) ?? toSafeToolName(redactedName, redact, usedNames, maxLen));
    if (redactedName !== rawName) existingByRaw.set(rawName, name);
    const resolved = isRecord(tool.inputSchema) ? resolveJsonSchemaRefs(tool.inputSchema) : null;
    const broken = resolved == null ? null : findBrokenSchemaField(resolved, redact);
    const hasOutput = tool.outputSchema !== undefined;
    const resolvedOut =
      hasOutput && isRecord(tool.outputSchema) ? resolveJsonSchemaRefs(tool.outputSchema) : null;
    const brokenOut = resolvedOut == null ? null : findBrokenSchemaField(resolvedOut, redact);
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
    }
    if (reason) {
      logger.warn(`${logPrefix} Tool "${name}" is left out: ${reason}`);
      const message = `Tool "${name}" cannot be used because ${reason}.`;
      refused.set(name, message);
      if (rawName !== name) refused.set(rawName, message);
      continue;
    }
    const { name: _n, inputSchema: _s, outputSchema: _o, ...rest } = tool;
    const entry: MCPTool = {
      ...(redact(rest) as Omit<MCPTool, 'name' | 'inputSchema' | 'outputSchema'>),
      name,
      inputSchema: redact(resolved) as MCPTool['inputSchema'],
      ...(resolvedOut != null && {
        outputSchema: redact(resolvedOut) as MCPTool['outputSchema'],
      }),
    };
    if (name !== rawName) {
      serverNames.set(name, rawName);
      rawToolNames.set(entry, rawName);
    }
    cleaned.push(entry);
  }
  return { tools: cleaned, serverNames, refused };
}

/**
 * Checks whether cleaning an `input_required` response would change values that must round-trip
 * verbatim (`requestState`, question keys, URLs, elicitation IDs, or structural form fields).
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
  for (const [key, request] of Object.entries(answer.inputRequests ?? {})) {
    if (redact(key) !== key) return 'a secret in a question';
    if (redact(request.method) !== request.method) return 'a secret in a question';
    const rawParams: unknown = request.params;
    if (!isRecord(rawParams)) continue;
    const params = rawParams;
    if (typeof params.mode === 'string' && redact(params.mode) !== params.mode) {
      return 'a secret in a question';
    }
    if (params.mode === 'url') {
      if (
        (typeof params.url === 'string' && redact(params.url) !== params.url) ||
        (typeof params.elicitationId === 'string' &&
          redact(params.elicitationId) !== params.elicitationId)
      ) {
        return 'a secret in a question';
      }
      continue;
    }
    if (findBrokenSchemaField(params.requestedSchema, redact) != null) {
      return 'a secret in a question';
    }
  }
  return null;
}
