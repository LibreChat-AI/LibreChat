import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';

const MAX_FIELDS = 8;
const safeName = (name: string): string => name.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);

const typeChecks: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
  number: (value) => typeof value === 'number',
  integer: (value) => Number.isInteger(value),
  array: (value) => Array.isArray(value),
  object: (value) => value != null && typeof value === 'object' && !Array.isArray(value),
  null: (value) => value === null,
};

const MAX_UNION_DEPTH = 3;

/**
 * Declared JSON types of a property, read from `type` (a string or an array), an
 * `anyOf`/`oneOf` union, and the OpenAPI-style `nullable` flag that the Gemini
 * sanitizer leaves behind. Undefined when any member cannot be checked here.
 */
function declaredTypes(property: unknown, depth = 0): string[] | undefined {
  if (property == null || typeof property !== 'object' || depth > MAX_UNION_DEPTH) {
    return undefined;
  }
  const types = new Set<string>();
  if ('type' in property) {
    const declared = Array.isArray(property.type) ? property.type : [property.type];
    for (const type of declared) {
      if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(typeChecks, type)) {
        return undefined;
      }
      types.add(type);
    }
  } else {
    let union: unknown;
    if ('anyOf' in property) {
      union = property.anyOf;
    } else if ('oneOf' in property) {
      union = property.oneOf;
    }
    if (!Array.isArray(union)) {
      return undefined;
    }
    for (const branch of union) {
      const branchTypes = declaredTypes(branch, depth + 1);
      if (branchTypes == null) {
        return undefined;
      }
      branchTypes.forEach((type) => types.add(type));
    }
  }
  if (types.size === 0) {
    return undefined;
  }
  if ('nullable' in property && property.nullable === true) {
    types.add('null');
  }
  return [...types];
}

type Schema = Record<string, unknown>;

/** Nodes read per call, so that a large input cannot make an error message expensive. */
const MAX_NODES = 5000;
/** Of one list, so that a long one does not use up what the fields beside it need. */
const MAX_LIST_ITEMS = 200;
const MAX_DEPTH = 12;
const MAX_ENUM_LENGTH = 120;

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const isRecord = (value: unknown): value is Schema =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Follows references inside the same document, such as the `$defs` that Pydantic writes. */
function resolveSchema(schema: unknown, root: Schema): Schema | undefined {
  let current = schema;
  for (let hops = 0; hops < MAX_DEPTH; hops++) {
    if (!isRecord(current)) {
      return undefined;
    }
    const ref = current.$ref;
    if (typeof ref !== 'string') {
      return current;
    }
    if (ref !== '#' && !ref.startsWith('#/')) {
      return undefined;
    }
    let target: unknown = root;
    for (const part of ref.split('/').slice(1)) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      target = isRecord(target) && own(target, key) ? target[key] : undefined;
    }
    current = target;
  }
  return undefined;
}

/**
 * The one member of a union that the value can be meant for. Where two members take the type of
 * the value, neither can be named as the rule that was broken.
 */
function selectBranch(schema: Schema, value: unknown, root: Schema): Schema | undefined {
  const union = schema.anyOf ?? schema.oneOf;
  if (!Array.isArray(union)) {
    return undefined;
  }
  const matches: Schema[] = [];
  for (const member of union) {
    const branch = resolveSchema(member, root);
    const types = declaredTypes(branch);
    if (branch == null || types == null) {
      return undefined;
    }
    if (types.some((type) => typeChecks[type](value))) {
      matches.push(branch);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** The size of a text as JSON Schema counts it: in characters, not in UTF-16 units. */
function countCharacters(value: string): number {
  let count = 0;
  for (const _character of value) {
    count++;
  }
  return count;
}

function matchesPattern(value: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, 'u').test(value);
  } catch {
    /** A pattern that cannot be read here is no evidence against the value. */
    return true;
  }
}

function describeEnum(members: unknown[]): string {
  const listed = members.map((member) => JSON.stringify(member)).join(', ');
  return listed.length <= MAX_ENUM_LENGTH ? `not one of ${listed}` : 'not one of the listed values';
}

const isPrimitive = (value: unknown): boolean => value === null || typeof value !== 'object';

/** The rule of `schema` that `value` breaks by itself, worded from the schema alone. */
function brokenRule(schema: Schema, value: unknown): string | undefined {
  if (Array.isArray(schema.enum) && schema.enum.every(isPrimitive)) {
    if (!schema.enum.includes(value)) {
      return describeEnum(schema.enum);
    }
  }
  if (own(schema, 'const') && isPrimitive(schema.const) && schema.const !== value) {
    return describeEnum([schema.const]);
  }
  if (typeof value === 'string') {
    const { minLength, maxLength, pattern } = schema;
    if (isLimit(maxLength) && value.length > maxLength && countCharacters(value) > maxLength) {
      return `longer than ${plural(maxLength, 'character')}`;
    }
    if (isLimit(minLength) && (value.length < minLength || countCharacters(value) < minLength)) {
      return `shorter than ${plural(minLength, 'character')}`;
    }
    if (typeof pattern === 'string' && !matchesPattern(value, pattern)) {
      return 'does not match the declared pattern';
    }
    return undefined;
  }
  if (typeof value === 'number') {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema;
    if (isLimit(minimum) && value < minimum) {
      return `less than ${minimum}`;
    }
    if (isLimit(maximum) && value > maximum) {
      return `greater than ${maximum}`;
    }
    if (isLimit(exclusiveMinimum) && value <= exclusiveMinimum) {
      return `not greater than ${exclusiveMinimum}`;
    }
    if (isLimit(exclusiveMaximum) && value >= exclusiveMaximum) {
      return `not less than ${exclusiveMaximum}`;
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    const { minItems, maxItems } = schema;
    if (isLimit(maxItems) && value.length > maxItems) {
      return `more than ${plural(maxItems, 'item')}`;
    }
    if (isLimit(minItems) && value.length < minItems) {
      return `fewer than ${plural(minItems, 'item')}`;
    }
  }
  return undefined;
}

interface Problems {
  missing: string[];
  types: string[];
  rules: string[];
}

interface Node {
  schema: unknown;
  value: unknown;
  path: string;
  depth: number;
}

/**
 * Compares the input with its schema and names each field by its path. A path holds only names
 * that the schema declares and positions in a list: a key that the caller made up can be a secret
 * as much as its value.
 */
function findProblems(root: Schema, input: unknown): Problems {
  const missing = new Set<string>();
  const types = new Set<string>();
  const rules = new Set<string>();
  const add = (list: Set<string>, text: string) => {
    if (list.size < MAX_FIELDS) {
      list.add(text);
    }
  };
  const join = (path: string, name: string | number): string => {
    const field = typeof name === 'number' ? String(name) : safeName(name);
    return path ? `${path}.${field}` : field;
  };

  /** In breadth-first order, so that a field near the top is named before one below it. */
  const queue: Node[] = [{ schema: root, value: input, path: '', depth: 0 }];
  const push = (node: Node) => {
    if (queue.length < MAX_NODES && node.depth <= MAX_DEPTH) {
      queue.push(node);
    }
  };

  for (let index = 0; index < queue.length; index++) {
    const { value, path, depth } = queue[index];
    const schema = resolveSchema(queue[index].schema, root);
    if (schema == null) {
      continue;
    }
    if (path) {
      const expected = declaredTypes(schema);
      if (expected != null && !expected.some((type) => typeChecks[type](value))) {
        add(types, `${path} (expected ${expected.join(' or ')})`);
        continue;
      }
      /** `nullable` takes null whatever else the schema asks for. */
      if (value === null && expected?.includes('null')) {
        continue;
      }
      const rule = brokenRule(schema, value);
      if (rule != null) {
        add(rules, `${path}: ${rule}`);
      }
    }

    const branch = selectBranch(schema, value, root);
    if (branch != null) {
      push({ schema: branch, value, path, depth: depth + 1 });
    }
    if (Array.isArray(schema.allOf)) {
      for (const member of schema.allOf) {
        push({ schema: member, value, path, depth: depth + 1 });
      }
    }

    if (Array.isArray(value)) {
      const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
      const count = Math.min(value.length, MAX_LIST_ITEMS);
      for (let position = 0; position < count; position++) {
        const item = position < prefix.length ? prefix[position] : schema.items;
        if (!isRecord(item)) {
          break;
        }
        push({
          schema: item,
          value: value[position],
          path: join(path, position),
          depth: depth + 1,
        });
      }
      continue;
    }

    const fields = isRecord(value) ? value : undefined;
    if (Array.isArray(schema.required) && (fields != null || !path)) {
      for (const field of schema.required) {
        if (typeof field === 'string' && (fields == null || !own(fields, field))) {
          add(missing, join(path, field));
        }
      }
    }
    if (fields == null) {
      continue;
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [field, property] of Object.entries(properties)) {
      if (own(fields, field)) {
        push({
          schema: property,
          value: Object.getOwnPropertyDescriptor(fields, field)?.value,
          path: join(path, field),
          depth: depth + 1,
        });
      }
    }
  }
  return { missing: [...missing], types: [...types], rules: [...rules] };
}

/** Read only schema-owned field names; parser messages/output can contain input secrets. */
export function toolValidationFeedback(
  error: unknown,
  toolName: string,
  schema?: StructuredToolInterface['schema'],
  input?: unknown,
  canCheckBackground = false,
): string | undefined {
  if (
    !(error instanceof Error) ||
    error.constructor.name !== 'ToolInputParsingException' ||
    !error.message.startsWith('Received tool input did not match expected schema')
  ) {
    return undefined;
  }
  const problems = isRecord(schema) ? findProblems(schema, input) : undefined;
  const missing = problems?.missing.length
    ? ` Missing required fields: ${problems.missing.join(', ')}.`
    : '';
  const invalidTypes = problems?.types.length
    ? ` Invalid field types: ${problems.types.join(', ')}.`
    : '';
  const invalidValues = problems?.rules.length
    ? ` Invalid field values: ${problems.rules.join('; ')}.`
    : '';
  const polling =
    canCheckBackground &&
    input != null &&
    typeof input === 'object' &&
    own(input, 'background_task_id')
      ? ' To inspect an existing background task, call check_background_task with background_task_id.'
      : '';
  return `Tool "${safeName(toolName)}" input failed schema validation.${missing}${invalidTypes}${invalidValues} Use this tool's declared arguments.${polling}`;
}
