import { resolveJsonSchemaRefs } from './zod';

const UNSAFE_REF_KEYS = ['$ref', '$dynamicRef', '$recursiveRef'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Fast check for whether top-level tool arguments contain any empty-string value. */
export function hasEmptyStringArg(args: unknown): args is Record<string, unknown> {
  if (!isPlainRecord(args)) {
    return false;
  }
  return Object.values(args).some((value) => value === '');
}

/** Whether a property's schema explicitly permits an empty string via `const` or `enum`. */
function allowsEmptyString(schema: unknown, visited: Set<object> = new Set()): boolean {
  if (!isPlainRecord(schema)) {
    return false;
  }
  if (visited.has(schema)) {
    return false;
  }
  visited.add(schema);

  if (schema.const === '') {
    return true;
  }
  if (Array.isArray(schema.enum) && schema.enum.includes('')) {
    return true;
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[key];
    if (Array.isArray(branches) && branches.some((branch) => allowsEmptyString(branch, visited))) {
      return true;
    }
  }
  return false;
}

function addStringEntries(entries: unknown, target: Set<string>): boolean {
  if (!Array.isArray(entries)) {
    return false;
  }
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      return false;
    }
    target.add(entry);
  }
  return true;
}

/**
 * Collects top-level keys that must NOT be stripped when empty, walking root-level
 * object composition keywords (`allOf`, `anyOf`, `oneOf`, `if`/`then`/`else`,
 * `dependentRequired`, `dependencies`, `dependentSchemas`).
 *
 * Returns `false` (fail closed) whenever optionality cannot be established safely
 * (e.g. unresolved `$ref`, `not`, `minProperties > 0`, boolean `false` subschema,
 * or malformed constraints).
 */
function collectProtectedKeys(
  node: unknown,
  protectedKeys: Set<string>,
  visited: Set<object>,
  protectAllProperties: boolean,
): boolean {
  if (node === true) {
    return true;
  }
  if (!isPlainRecord(node)) {
    return false;
  }
  if (visited.has(node)) {
    return true;
  }
  visited.add(node);

  for (const refKey of UNSAFE_REF_KEYS) {
    if (refKey in node && node[refKey] !== undefined) {
      return false;
    }
  }
  if ('not' in node && node.not !== undefined) {
    return false;
  }
  if (typeof node.minProperties === 'number' && node.minProperties > 0) {
    return false;
  }

  if ('required' in node && node.required !== undefined) {
    if (!addStringEntries(node.required, protectedKeys)) {
      return false;
    }
  }

  if (isPlainRecord(node.properties)) {
    for (const [propKey, propSchema] of Object.entries(node.properties)) {
      if (protectAllProperties || allowsEmptyString(propSchema)) {
        protectedKeys.add(propKey);
      }
    }
  }

  if ('dependentRequired' in node && node.dependentRequired !== undefined) {
    if (!isPlainRecord(node.dependentRequired)) {
      return false;
    }
    for (const deps of Object.values(node.dependentRequired)) {
      if (!addStringEntries(deps, protectedKeys)) {
        return false;
      }
    }
  }

  if ('dependencies' in node && node.dependencies !== undefined) {
    if (!isPlainRecord(node.dependencies)) {
      return false;
    }
    for (const dep of Object.values(node.dependencies)) {
      if (Array.isArray(dep)) {
        if (!addStringEntries(dep, protectedKeys)) {
          return false;
        }
      } else if (!collectProtectedKeys(dep, protectedKeys, visited, protectAllProperties)) {
        return false;
      }
    }
  }

  if ('dependentSchemas' in node && node.dependentSchemas !== undefined) {
    if (!isPlainRecord(node.dependentSchemas)) {
      return false;
    }
    for (const sub of Object.values(node.dependentSchemas)) {
      if (!collectProtectedKeys(sub, protectedKeys, visited, protectAllProperties)) {
        return false;
      }
    }
  }

  for (const listKey of ['allOf', 'anyOf'] as const) {
    if (listKey in node && node[listKey] !== undefined) {
      const branches = node[listKey];
      if (!Array.isArray(branches)) {
        return false;
      }
      for (const branch of branches) {
        if (!collectProtectedKeys(branch, protectedKeys, visited, protectAllProperties)) {
          return false;
        }
      }
    }
  }

  if ('oneOf' in node && node.oneOf !== undefined) {
    const branches = node.oneOf;
    if (!Array.isArray(branches)) {
      return false;
    }
    for (const branch of branches) {
      if (!collectProtectedKeys(branch, protectedKeys, visited, true)) {
        return false;
      }
    }
  }

  if ('if' in node && node.if !== undefined) {
    if (!collectProtectedKeys(node.if, protectedKeys, visited, true)) {
      return false;
    }
  }
  if ('then' in node && node.then !== undefined) {
    if (!collectProtectedKeys(node.then, protectedKeys, visited, protectAllProperties)) {
      return false;
    }
  }
  if ('else' in node && node.else !== undefined) {
    if (!collectProtectedKeys(node.else, protectedKeys, visited, protectAllProperties)) {
      return false;
    }
  }

  return true;
}

/**
 * Drops top-level `""` (empty-string) arguments whose keys are provably optional
 * under the tool's JSON Schema. Required arguments (including those required via
 * composed schemas such as `allOf`, `anyOf`, `oneOf`, `if`/`then`/`else`,
 * `dependentRequired`, `dependencies`, and `dependentSchemas`), fields whose schema
 * explicitly allows `""`, non-string falsy values (`0`, `false`, `null`), nested
 * objects, and non-object arguments are preserved unchanged.
 *
 * Fails closed: when no schema is available or optionality cannot be established
 * safely, returns `args` unchanged.
 */
export function omitEmptyOptionalToolArgs<T>(
  args: T,
  schema: Record<string, unknown> | null | undefined,
): T {
  if (!hasEmptyStringArg(args) || !isPlainRecord(schema)) {
    return args;
  }

  const protectedKeys = new Set<string>();
  /** Preserve root sibling `required` before `resolveJsonSchemaRefs`, which merges a root `$ref` with `Object.assign`. */
  if ('required' in schema && schema.required !== undefined) {
    if (!addStringEntries(schema.required, protectedKeys)) {
      return args;
    }
  }

  const resolved = resolveJsonSchemaRefs(schema);
  if (!collectProtectedKeys(resolved, protectedKeys, new Set(), false)) {
    return args;
  }

  let omitted = false;
  const kept: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === '' && !protectedKeys.has(key)) {
      omitted = true;
      continue;
    }
    kept.push([key, value]);
  }

  return omitted ? (Object.fromEntries(kept) as T) : args;
}
