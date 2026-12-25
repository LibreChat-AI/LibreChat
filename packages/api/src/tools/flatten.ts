import type { SchemaNode, SchemaValue } from './schemaKeywords';
import { resolveJsonSchemaRefs } from '~/mcp/zod';
import { isSchemaNode } from './schemaKeywords';

/** Keywords Anthropic or OpenAI refuse at the root of a tool's parameters. */
const ROOT_COMBINATORS = ['allOf', 'anyOf', 'oneOf', 'not', 'enum'] as const;

/** Keywords whose value maps argument names, or patterns of them, to their schemas. */
const FIELD_MAPS = ['properties', 'patternProperties'] as const;

/** Keywords that describe a value without constraining it. */
const ANNOTATIONS: ReadonlySet<string> = new Set(['title', 'description', 'default', 'examples']);

type Schema = SchemaValue | undefined;

/** Argument names come from third parties, and assigning to `__proto__` would drop the argument. */
function setField(target: SchemaNode, name: string, value: Schema): void {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function distinct(schemas: Schema[]): SchemaValue[] {
  const seen = new Map<string, SchemaValue>();
  for (const schema of schemas) {
    if (schema !== undefined) {
      seen.set(JSON.stringify(schema), schema);
    }
  }
  return [...seen.values()];
}

/** A value any of `schemas` takes. `false` is how a branch forbids an argument another one takes. */
function anyOf(schemas: Schema[]): SchemaValue {
  const options = distinct(schemas).filter((schema) => schema !== false);
  return options.length > 1 ? { anyOf: options } : (options[0] ?? false);
}

/** A value all of `schemas` take: one schema unless two of them state a constraint differently. */
function allOf(schemas: Schema[]): SchemaValue {
  const options = distinct(schemas).filter((schema) => schema !== true);
  const merged: SchemaNode = {};
  for (const option of options) {
    if (!isSchemaNode(option)) {
      return option;
    }
    for (const [key, value] of Object.entries(option)) {
      const conflicts = !ANNOTATIONS.has(key) && distinct([merged[key], value]).length > 1;
      if (conflicts) {
        return { allOf: options };
      }
      merged[key] = value;
    }
  }
  return options.length > 0 ? merged : true;
}

function requiredNames(schema: SchemaNode): SchemaValue[] {
  return Array.isArray(schema.required) ? schema.required : [];
}

/** The arguments of all `schemas`, with the definitions of one argument put through `combine`. */
function combineFields(
  schemas: SchemaNode[],
  combine: (definitions: Schema[]) => SchemaValue,
): SchemaNode {
  const result: SchemaNode = {};
  for (const key of FIELD_MAPS) {
    const definitions = new Map<string, Schema[]>();
    for (const { [key]: map } of schemas) {
      for (const [name, field] of isSchemaNode(map) ? Object.entries(map) : []) {
        const known = definitions.get(name);
        if (known) {
          known.push(field);
        } else {
          definitions.set(name, [field]);
        }
      }
    }
    if (definitions.size > 0) {
      const fields: SchemaNode = {};
      definitions.forEach((list, name) => setField(fields, name, combine(list)));
      result[key] = fields;
    }
  }
  return result;
}

/** Every constraint of `parts` at once, so their `required` lists add up. */
function intersect(parts: SchemaNode[]): SchemaNode {
  const result: SchemaNode = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      result[key] ??= value;
    }
  }
  const required = distinct(parts.flatMap(requiredNames));
  if (required.length > 0) {
    result.required = required;
  }
  const additional = distinct(parts.map((part) => part.additionalProperties));
  if (additional.length > 0) {
    result.additionalProperties = additional.includes(false) ? false : allOf(additional);
  }
  return Object.assign(result, combineFields(parts, allOf));
}

/**
 * One object schema that takes the arguments of every alternative. An argument is required only
 * when all of them require it, and an argument they define differently keeps each definition.
 * An alternative that leaves an argument undeclared adds no definition, even when it is open to
 * other arguments: reading that as "any value" would strip the type from every branch's own fields.
 */
function unite(alternatives: SchemaNode[]): SchemaNode {
  if (alternatives.length < 2) {
    return alternatives[0] ?? {};
  }
  const result = combineFields(alternatives, anyOf);
  const requiredBy = new Map<SchemaValue, number>();
  for (const alternative of alternatives) {
    for (const name of new Set(requiredNames(alternative))) {
      requiredBy.set(name, (requiredBy.get(name) ?? 0) + 1);
    }
  }
  const required = [...requiredBy.keys()].filter(
    (name) => requiredBy.get(name) === alternatives.length,
  );
  if (required.length > 0) {
    result.required = required;
  }
  /** One alternative open to other arguments leaves the whole union open. */
  const additional = alternatives.map((alternative) => alternative.additionalProperties);
  if (additional.every((policy) => policy !== undefined && policy !== true)) {
    result.additionalProperties = anyOf(additional);
  }
  return result;
}

/** The members a tool call can match: its arguments are always an object. */
function objectMembers(members: Schema): SchemaNode[] {
  if (!Array.isArray(members)) {
    return [];
  }
  return members.flatMap((member) => {
    if (member === true) {
      return [{}];
    }
    if (!isSchemaNode(member)) {
      return [];
    }
    const types = Array.isArray(member.type) ? member.type : [member.type ?? 'object'];
    return types.includes('object') ? [flattenNode(member)] : [];
  });
}

function flattenNode(node: SchemaNode): SchemaNode {
  const base = { ...node };
  for (const key of ROOT_COMBINATORS) {
    delete base[key];
  }
  /** OpenAPI's companion to the union removed here. */
  delete base.discriminator;
  return intersect([
    base,
    ...objectMembers(node.allOf),
    unite(objectMembers(node.anyOf)),
    unite(objectMembers(node.oneOf)),
  ]);
}

/**
 * Rewrites tool parameters that combine schemas at the root as one plain object schema. Anthropic
 * and OpenAI answer 400 to `oneOf`, `anyOf` and `allOf` there (OpenAI to `not` and `enum` too),
 * which fails the whole request over one tool. Combinators below the root are supported and stay.
 *
 * The result may accept arguments the source refuses, such as two exclusive ones together: the
 * tool's own schema still checks them when it runs. It never refuses arguments a branch declares.
 * Without a root combinator the schema comes back as the same object; the input is not written to.
 */
export function flattenRootCombinators<T extends SchemaNode>(schema: T): T {
  if (ROOT_COMBINATORS.every((key) => schema[key] === undefined)) {
    return schema;
  }
  const flat = flattenNode(resolveJsonSchemaRefs(schema));
  return { ...flat, type: 'object', properties: flat.properties ?? {} } as unknown as T;
}
