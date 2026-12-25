/**
 * Largest `maxLength` a tool parameter schema may declare. Bedrock rejects the whole request for
 * most model families when a tool schema exceeds it (`'maxLength' must not exceed 10000`), so a
 * built-in tool leaves a longer limit out of its schema and enforces it in its handler, and
 * third-party schemas are clamped for those models (see `capsToolSchemaStringLength`).
 */
export const MAX_TOOL_SCHEMA_STRING_LENGTH = 10_000;

/** Extended JSON Schema type that includes standard validation keywords */
export type ExtendedJsonSchema = {
  type?: 'string' | 'number' | 'integer' | 'float' | 'boolean' | 'array' | 'object' | 'null';
  enum?: (string | number | boolean | null)[];
  items?: ExtendedJsonSchema;
  properties?: Record<string, ExtendedJsonSchema>;
  required?: string[];
  description?: string;
  additionalProperties?: boolean | ExtendedJsonSchema;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  format?: string;
  default?: unknown;
  const?: unknown;
  oneOf?: ExtendedJsonSchema[];
  anyOf?: ExtendedJsonSchema[];
  allOf?: ExtendedJsonSchema[];
  $ref?: string;
  $defs?: Record<string, ExtendedJsonSchema>;
  definitions?: Record<string, ExtendedJsonSchema>;
};
