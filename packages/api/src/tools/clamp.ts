import { Providers } from '@librechat/agents';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import { MAX_TOOL_SCHEMA_STRING_LENGTH } from './registry/schema';

type SchemaValue = string | number | boolean | null | SchemaValue[] | SchemaNode;
type SchemaNode = { [key: string]: SchemaValue | undefined };

/** Keywords whose value is a subschema, or a list of subschemas (`items` may be either). */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'allOf',
  'anyOf',
  'oneOf',
]);

/** Keywords whose value maps names to subschemas. */
const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
]);

/** Clamped results by source node: a node shared within a schema maps to one copy. */
type ClampMemo = Map<SchemaNode, SchemaNode>;

function isSchemaNode(value: SchemaValue | undefined): value is SchemaNode {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function clampSubschema(value: SchemaValue | undefined, memo: ClampMemo): SchemaValue | undefined {
  if (Array.isArray(value)) {
    return clampList(value, memo);
  }
  return isSchemaNode(value) ? clampNode(value, memo) : value;
}

function clampList(list: SchemaValue[], memo: ClampMemo): SchemaValue[] {
  let next: SchemaValue[] | undefined;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const clamped = isSchemaNode(item) ? clampNode(item, memo) : item;
    if (clamped !== item) {
      next ??= list.slice();
      next[i] = clamped;
    }
  }
  return next ?? list;
}

function clampMap(map: SchemaNode, memo: ClampMemo): SchemaNode {
  let next: SchemaNode | undefined;
  for (const key of Object.keys(map)) {
    const value = map[key];
    const clamped = isSchemaNode(value) ? clampNode(value, memo) : value;
    if (clamped !== value) {
      next ??= { ...map };
      next[key] = clamped;
    }
  }
  return next ?? map;
}

/** Marks a keyword the copy leaves out. */
const OMIT = Symbol('omit');

/**
 * An oversized `maxLength` drops to the cap, unless the node's `minLength` is above the cap too:
 * lowering it would leave no valid string, so the bound is left out and the tool's own schema
 * keeps enforcing it at execution.
 */
function clampMaxLength(
  node: SchemaNode,
  value: SchemaValue | undefined,
): SchemaValue | undefined | typeof OMIT {
  if (typeof value !== 'number' || value <= MAX_TOOL_SCHEMA_STRING_LENGTH) {
    return value;
  }
  const { minLength } = node;
  return typeof minLength === 'number' && minLength > MAX_TOOL_SCHEMA_STRING_LENGTH
    ? OMIT
    : MAX_TOOL_SCHEMA_STRING_LENGTH;
}

function clampKeyword(
  node: SchemaNode,
  key: string,
  memo: ClampMemo,
): SchemaValue | undefined | typeof OMIT {
  const value = node[key];
  if (key === 'maxLength') {
    return clampMaxLength(node, value);
  }
  if (SUBSCHEMA_KEYWORDS.has(key)) {
    return clampSubschema(value, memo);
  }
  if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isSchemaNode(value)) {
    return clampMap(value, memo);
  }
  return value;
}

/**
 * Copy-on-write: a node is copied only when something under it changes, so an unchanged
 * schema keeps its identity. The memo entry is set before descending, so a cyclic reference
 * resolves to its source node instead of recursing forever.
 */
function clampNode(node: SchemaNode, memo: ClampMemo): SchemaNode {
  const known = memo.get(node);
  if (known != null) {
    return known;
  }
  memo.set(node, node);
  let next: SchemaNode | undefined;
  for (const key of Object.keys(node)) {
    const value = node[key];
    const clamped = clampKeyword(node, key, memo);
    if (clamped === value) {
      continue;
    }
    next ??= { ...node };
    if (clamped === OMIT) {
      delete next[key];
    } else {
      next[key] = clamped;
    }
  }
  const result = next ?? node;
  memo.set(node, result);
  return result;
}

/**
 * Returns `schema` with every `maxLength` above `MAX_TOOL_SCHEMA_STRING_LENGTH` lowered to it
 * (or left out where a `minLength` above the cap would make the lowered bound unsatisfiable),
 * walking subschemas only (so a `default` or `enum` value shaped like a schema is left alone).
 * The input is never written to: changed nodes are copied, and a schema that needs no change
 * is returned as the same object.
 */
export function clampSchemaMaxLength<T extends SchemaNode>(schema: T): T {
  return clampNode(schema, new Map()) as T;
}

function clampToolDefinition(definition: LCTool, clamped: Map<LCTool, LCTool>): LCTool {
  const known = clamped.get(definition);
  if (known != null) {
    return known;
  }
  const { parameters } = definition;
  const nextParameters = parameters == null ? parameters : clampSchemaMaxLength(parameters);
  const result =
    nextParameters === parameters ? definition : { ...definition, parameters: nextParameters };
  clamped.set(definition, result);
  return result;
}

function clampDefinitions(definitions: LCTool[], clamped: Map<LCTool, LCTool>): LCTool[] {
  let next: LCTool[] | undefined;
  for (let i = 0; i < definitions.length; i++) {
    const definition = definitions[i];
    const result = clampToolDefinition(definition, clamped);
    if (result !== definition) {
      next ??= definitions.slice();
      next[i] = result;
    }
  }
  return next ?? definitions;
}

function clampRegistry(
  registry: LCToolRegistry | undefined,
  clamped: Map<LCTool, LCTool>,
): LCToolRegistry | undefined {
  if (registry == null) {
    return registry;
  }
  let next: LCToolRegistry | undefined;
  for (const [name, definition] of registry) {
    const result = clampToolDefinition(definition, clamped);
    if (result !== definition) {
      next ??= new Map(registry);
      next.set(name, result);
    }
  }
  return next ?? registry;
}

/** Bedrock model families verified to accept a tool schema `maxLength` above the cap. */
const BEDROCK_UNCAPPED_FAMILIES: ReadonlySet<string> = new Set(['anthropic', 'amazon']);

/** Cross-region inference profile prefixes, as in `us.anthropic.…` or `global.amazon.…`. */
const BEDROCK_PROFILE_PREFIXES: ReadonlySet<string> = new Set([
  'us',
  'us-gov',
  'eu',
  'apac',
  'jp',
  'au',
  'ca',
  'global',
]);

function bedrockModelFamily(model: string): string | undefined {
  const [first, second] = model.toLowerCase().split('.');
  return BEDROCK_PROFILE_PREFIXES.has(first) ? second : first;
}

/**
 * Whether a provider rejects tool schemas whose `maxLength` exceeds
 * `MAX_TOOL_SCHEMA_STRING_LENGTH`. Bedrock Converse answers `'maxLength' must not exceed 10000`
 * (10000 passes, 10001 fails) for every third-party family probed: OpenAI, xAI, DeepSeek,
 * Mistral, Qwen, Kimi, MiniMax, GLM, Nemotron and Gemma. Its Anthropic and Amazon models accept
 * any value. Deny by default: a Bedrock model outside those two families, or an id that cannot
 * be classified (an ARN, an application inference profile), is capped.
 */
export function capsToolSchemaStringLength(provider: string, model: string | undefined): boolean {
  if (provider !== Providers.BEDROCK) {
    return false;
  }
  const family = model == null ? undefined : bedrockModelFamily(model);
  return family == null || !BEDROCK_UNCAPPED_FAMILIES.has(family);
}

interface ToolSurface {
  toolDefinitions: LCTool[];
  toolRegistry: LCToolRegistry | undefined;
}

/**
 * Clamps the tool definitions and registry an agent hands to the model, at the boundary where
 * they leave LibreChat. Third-party schemas (MCP servers, OpenAPI actions) cannot be fixed at
 * their source, and a provider that enforces the cap rejects the whole request over one
 * oversized `maxLength`. Tool execution keeps the original schemas, so each tool's real limit is
 * still enforced by the tool itself. An unchanged definition, list, or registry is returned as
 * the same object, and a definition shared by the list and the registry maps to one copy.
 */
export function clampToolSurface(surface: ToolSurface): ToolSurface {
  const clamped = new Map<LCTool, LCTool>();
  const toolDefinitions = clampDefinitions(surface.toolDefinitions, clamped);
  const toolRegistry = clampRegistry(surface.toolRegistry, clamped);
  return { toolDefinitions, toolRegistry };
}

/**
 * The tool surface one agent sends to its own provider and model: clamped where
 * {@link capsToolSchemaStringLength} says the provider enforces the cap, otherwise unchanged.
 */
export function limitToolSurfaceForModel(
  target: { provider: string; model: string | undefined },
  surface: ToolSurface,
): ToolSurface {
  return capsToolSchemaStringLength(target.provider, target.model)
    ? clampToolSurface(surface)
    : surface;
}
