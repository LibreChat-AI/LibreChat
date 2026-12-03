function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a subschema declares its own resource boundary (`$id` or Draft-04 `id`). */
function isNestedResource(node: Record<string, unknown>, root: Record<string, unknown>): boolean {
  return node !== root && (typeof node.$id === 'string' || typeof node.id === 'string');
}

/** Fast check for whether top-level tool arguments contain any empty-string value. */
export function hasEmptyStringArg(args: unknown): args is Record<string, unknown> {
  if (!isPlainRecord(args)) {
    return false;
  }
  return Object.values(args).some((value) => value === '');
}

/**
 * Resolves a local RFC 6901 JSON Pointer (`#` or `#/...`) against `root` using
 * own-property lookups only. Non-local URIs, malformed percent-encoding, dangling
 * pointers, and paths crossing a nested `$id`/`id` resource boundary return `undefined`.
 */
function resolveLocalPointer(root: Record<string, unknown>, pointer: string): unknown {
  if (pointer === '#') {
    return root;
  }
  if (!pointer.startsWith('#/')) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pointer.slice(2));
  } catch {
    return undefined;
  }
  const segments = decoded
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) {
        return undefined;
      }
      const index = Number(segment);
      if (index >= current.length) {
        return undefined;
      }
      current = current[index];
    } else if (isPlainRecord(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }

    if (isPlainRecord(current) && isNestedResource(current, root)) {
      return undefined;
    }
  }
  return current;
}

/** Whether a property's schema explicitly permits or targets an empty string (or has an opaque ref/constraint). */
function allowsEmptyString(
  schema: unknown,
  root: Record<string, unknown>,
  visited: Set<object> = new Set(),
): boolean {
  if (!isPlainRecord(schema)) {
    return false;
  }
  if (visited.has(schema)) {
    return false;
  }
  visited.add(schema);

  if (
    isNestedResource(schema, root) ||
    ('$dynamicRef' in schema && schema.$dynamicRef !== undefined) ||
    ('$recursiveRef' in schema && schema.$recursiveRef !== undefined) ||
    ('not' in schema && schema.not !== undefined) ||
    ('if' in schema && schema.if !== undefined) ||
    ('then' in schema && schema.then !== undefined) ||
    ('else' in schema && schema.else !== undefined)
  ) {
    return true;
  }
  if ('$ref' in schema && schema.$ref !== undefined) {
    if (typeof schema.$ref !== 'string') {
      return true;
    }
    const target = resolveLocalPointer(root, schema.$ref);
    if (target === undefined || allowsEmptyString(target, root, visited)) {
      return true;
    }
  }

  if (schema.const === '' || schema.maxLength === 0) {
    return true;
  }
  if (Array.isArray(schema.enum) && schema.enum.includes('')) {
    return true;
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[key];
    if (
      Array.isArray(branches) &&
      branches.some((branch) => allowsEmptyString(branch, root, visited))
    ) {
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
 * object composition keywords (`$ref`, `allOf`, `anyOf`, `oneOf`, `if`/`then`/`else`,
 * `dependentRequired`, `dependencies`, `dependentSchemas`) directly on the raw schema
 * so local `$ref` targets and sibling keywords are evaluated as a conjunction.
 *
 * Returns `false` (fail closed) whenever optionality cannot be established safely
 * (e.g. nested `$id`/`id` resource boundaries, external/dangling `$ref`,
 * `$dynamicRef`/`$recursiveRef`, object-level `const` or `enum`, `not`,
 * `minProperties > 0`, count/key constraints inside `oneOf`/`if`, empty-string
 * `patternProperties`/`additionalProperties`, boolean `false` subschemas, or
 * malformed constraints).
 */
function collectProtectedKeys(
  node: unknown,
  root: Record<string, unknown>,
  protectedKeys: Set<string>,
  visitedNormal: Set<object>,
  visitedProtectAll: Set<object>,
  protectAllProperties: boolean,
): boolean {
  if (node === true) {
    return true;
  }
  if (!isPlainRecord(node)) {
    return false;
  }
  const visited = protectAllProperties ? visitedProtectAll : visitedNormal;
  if (visited.has(node)) {
    return true;
  }
  visited.add(node);

  if (
    isNestedResource(node, root) ||
    ('$dynamicRef' in node && node.$dynamicRef !== undefined) ||
    ('$recursiveRef' in node && node.$recursiveRef !== undefined)
  ) {
    return false;
  }
  if ('$ref' in node && node.$ref !== undefined) {
    if (typeof node.$ref !== 'string') {
      return false;
    }
    const target = resolveLocalPointer(root, node.$ref);
    if (
      target === undefined ||
      !collectProtectedKeys(
        target,
        root,
        protectedKeys,
        visitedNormal,
        visitedProtectAll,
        protectAllProperties,
      )
    ) {
      return false;
    }
  }

  if ('const' in node && node.const !== undefined) {
    return false;
  }
  if ('enum' in node && node.enum !== undefined) {
    return false;
  }
  if ('not' in node && node.not !== undefined) {
    return false;
  }
  if (typeof node.minProperties === 'number' && node.minProperties > 0) {
    return false;
  }
  if (protectAllProperties) {
    if (
      ('maxProperties' in node && node.maxProperties !== undefined) ||
      ('patternProperties' in node && node.patternProperties !== undefined) ||
      ('propertyNames' in node && node.propertyNames !== undefined) ||
      ('additionalProperties' in node &&
        node.additionalProperties !== undefined &&
        node.additionalProperties !== true) ||
      ('unevaluatedProperties' in node &&
        node.unevaluatedProperties !== undefined &&
        node.unevaluatedProperties !== true)
    ) {
      return false;
    }
  }

  if ('patternProperties' in node && node.patternProperties !== undefined) {
    if (!isPlainRecord(node.patternProperties)) {
      return false;
    }
    for (const patternSchema of Object.values(node.patternProperties)) {
      if (allowsEmptyString(patternSchema, root)) {
        return false;
      }
    }
  }
  for (const extraKey of ['additionalProperties', 'unevaluatedProperties'] as const) {
    if (extraKey in node && isPlainRecord(node[extraKey])) {
      if (allowsEmptyString(node[extraKey], root)) {
        return false;
      }
    }
  }

  if ('required' in node && node.required !== undefined) {
    if (!addStringEntries(node.required, protectedKeys)) {
      return false;
    }
  }

  if (isPlainRecord(node.properties)) {
    for (const [propKey, propSchema] of Object.entries(node.properties)) {
      if (protectAllProperties || allowsEmptyString(propSchema, root)) {
        protectedKeys.add(propKey);
      }
    }
  }

  if ('dependentRequired' in node && node.dependentRequired !== undefined) {
    if (!isPlainRecord(node.dependentRequired)) {
      return false;
    }
    for (const [trigger, deps] of Object.entries(node.dependentRequired)) {
      if (protectAllProperties) {
        protectedKeys.add(trigger);
      }
      if (!addStringEntries(deps, protectedKeys)) {
        return false;
      }
    }
  }

  if ('dependencies' in node && node.dependencies !== undefined) {
    if (!isPlainRecord(node.dependencies)) {
      return false;
    }
    for (const [trigger, dep] of Object.entries(node.dependencies)) {
      if (Array.isArray(dep)) {
        if (protectAllProperties) {
          protectedKeys.add(trigger);
        }
        if (!addStringEntries(dep, protectedKeys)) {
          return false;
        }
      } else {
        /** Removing a schema-dependency trigger deactivates its subschema, which can break `unevaluatedProperties: false`. */
        protectedKeys.add(trigger);
        if (
          !collectProtectedKeys(
            dep,
            root,
            protectedKeys,
            visitedNormal,
            visitedProtectAll,
            protectAllProperties,
          )
        ) {
          return false;
        }
      }
    }
  }

  if ('dependentSchemas' in node && node.dependentSchemas !== undefined) {
    if (!isPlainRecord(node.dependentSchemas)) {
      return false;
    }
    for (const [trigger, sub] of Object.entries(node.dependentSchemas)) {
      /** Removing a `dependentSchemas` trigger deactivates its subschema, which can break `unevaluatedProperties: false`. */
      protectedKeys.add(trigger);
      if (
        !collectProtectedKeys(
          sub,
          root,
          protectedKeys,
          visitedNormal,
          visitedProtectAll,
          protectAllProperties,
        )
      ) {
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
        if (
          !collectProtectedKeys(
            branch,
            root,
            protectedKeys,
            visitedNormal,
            visitedProtectAll,
            protectAllProperties,
          )
        ) {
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
      if (
        !collectProtectedKeys(branch, root, protectedKeys, visitedNormal, visitedProtectAll, true)
      ) {
        return false;
      }
    }
  }

  if ('if' in node && node.if !== undefined) {
    if (
      !collectProtectedKeys(node.if, root, protectedKeys, visitedNormal, visitedProtectAll, true)
    ) {
      return false;
    }
  }
  if ('then' in node && node.then !== undefined) {
    if (
      !collectProtectedKeys(
        node.then,
        root,
        protectedKeys,
        visitedNormal,
        visitedProtectAll,
        protectAllProperties,
      )
    ) {
      return false;
    }
  }
  if ('else' in node && node.else !== undefined) {
    if (
      !collectProtectedKeys(
        node.else,
        root,
        protectedKeys,
        visitedNormal,
        visitedProtectAll,
        protectAllProperties,
      )
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Drops top-level `""` (empty-string) arguments whose keys are provably optional
 * under the tool's raw JSON Schema. Required arguments (including those required via
 * local `$ref` with siblings and composed schemas such as `allOf`, `anyOf`, `oneOf`,
 * `if`/`then`/`else`, `dependentRequired`, `dependencies`, and `dependentSchemas`),
 * fields whose schema explicitly allows `""`, non-string falsy values (`0`, `false`,
 * `null`), nested objects, and non-object arguments are preserved unchanged.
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
  if (!collectProtectedKeys(schema, schema, protectedKeys, new Set(), new Set(), false)) {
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
