export type SchemaValue = string | number | boolean | null | SchemaValue[] | SchemaNode;
export type SchemaNode = { [key: string]: SchemaValue | undefined };

export function isSchemaNode(value: SchemaValue | undefined): value is SchemaNode {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Keywords whose value is a subschema, or a list of subschemas (`items` may be either). */
export const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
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
export const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
]);
