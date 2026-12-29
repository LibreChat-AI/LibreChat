import { EventEmitter } from 'node:events';

/** Shorter values would also match ordinary text. */
const MIN_LENGTH = 8;

export const REDACTED = '[secret]';

const MAX_ERROR_NODES = 10_000;
const MAX_ERROR_DEPTH = 64;
const MAX_ERROR_BYTES = 10 * 1024 * 1024;
const CORE_ERROR_FIELDS = ['name', 'code', 'status', 'message', 'stack', 'cause', 'errors'];

/** The part of a value's base64 form that does not depend on what stands around the value. */
function getBase64Forms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  return [0, 1, 2].flatMap((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const stable = encoded.slice(
      Math.ceil((offset * 8) / 6),
      Math.floor(((offset + bytes.length) * 8) / 6),
    );
    return [stable, stable.replace(/\+/g, '-').replace(/\//g, '_')];
  });
}

/** Every form in which a service may echo a value, the longest first. */
function getForms(values: readonly string[]): string[] {
  const forms = values
    .filter((value) => value.length >= MIN_LENGTH)
    .flatMap((value) => [
      value,
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      new URLSearchParams([['', value]]).toString().slice(1),
      ...getBase64Forms(value),
    ]);
  return [...new Set(forms)]
    .filter((form) => form.length >= MIN_LENGTH)
    .sort((left, right) => right.length - left.length);
}

/** Live runtime handles (sockets, HTTP requests, streams, signals) are not error payloads. */
const isLiveHandle = (value: object): boolean =>
  value instanceof EventEmitter ||
  value instanceof Promise ||
  (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal);

/** Clones a frozen or non-configurable object while keeping its prototype and own symbols. */
function cloneObject(value: object): object {
  const clone = Object.create(Object.getPrototypeOf(value) as object | null) as object;
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d) continue;
    if (key === 'stack' && value instanceof Error && !('value' in d)) {
      try {
        Object.defineProperty(clone, key, {
          value: value.stack,
          writable: true,
          enumerable: d.enumerable,
          configurable: true,
        });
      } catch {
        // Ignore throwing stack getters
      }
      continue;
    }
    const desc =
      'value' in d ? { ...d, writable: true, configurable: true } : { ...d, configurable: true };
    Object.defineProperty(clone, key, desc);
  }
  return clone;
}

function writeField(
  target: object,
  from: string,
  to: string,
  value: unknown,
  enumerable: boolean,
): boolean {
  try {
    if (to !== from && !Reflect.deleteProperty(target, from)) return false;
    let key = to;
    for (let n = 2; to !== from && Object.prototype.hasOwnProperty.call(target, key); n++) {
      key = `${to}#${n}`;
    }
    Object.defineProperty(target, key, { value, writable: true, enumerable, configurable: true });
    return true;
  } catch {
    return false;
  }
}

/** Replaces values in a text, or in place in an object. */
export type Redactor = (value: unknown) => unknown;

/**
 * Replaces the given values wherever they appear in what a tool returns or throws. Objects are
 * changed in place, so one that appears twice or holds itself is covered as well, and a result
 * without any of the values costs no copy. Bytes outside errors are left as they are.
 */
export function createRedactor(values: readonly string[]): Redactor {
  const forms = getForms(values);

  function redactText(text: string): string {
    let result = text;
    for (const form of forms) {
      if (result.includes(form)) result = result.replaceAll(form, () => REDACTED);
    }
    return result;
  }

  if (forms.length === 0) return (value) => value;

  return (root) => {
    const seen = new WeakMap<object, unknown>();
    const seenInError = new WeakMap<object, unknown>();
    const mutated = new WeakSet<object>();
    const budget = { remaining: MAX_ERROR_NODES };
    const didChange = (raw: unknown, next: unknown): boolean =>
      next !== raw || (next != null && typeof next === 'object' && mutated.has(next));

    function walk(value: unknown, inError: boolean, depth: number, isCore = false): unknown {
      if (typeof value === 'string') return redactText(value);
      if (value == null || typeof value !== 'object') return value;
      if (ArrayBuffer.isView(value)) {
        if (!inError) return value;
        if (value.byteLength > MAX_ERROR_BYTES) return REDACTED;
        const text = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
        const next = redactText(text);
        if (next === text) return value;
        return Buffer.isBuffer(value) ? Buffer.from(next, 'utf8') : new TextEncoder().encode(next);
      }
      if (value instanceof URL) {
        const next = redactText(value.href);
        return next === value.href ? value : next;
      }
      if (isLiveHandle(value)) return value;
      const isError = value instanceof Error;
      const childInError = inError || isError;
      const visited = childInError ? seenInError : seen;
      if (visited.has(value)) return visited.get(value);
      if (inError && (depth >= MAX_ERROR_DEPTH || (!isCore && budget.remaining-- <= 0))) {
        return REDACTED;
      }

      if (Array.isArray(value)) {
        let target: unknown[] =
          Object.isFrozen(value) || Object.isSealed(value) ? value.slice() : value;
        visited.set(value, target);
        let changed = false;
        for (let i = 0; i < value.length; i++) {
          if (inError && budget.remaining-- <= 0) {
            try {
              target.length = i;
            } catch {
              target = value.slice(0, i);
              visited.set(value, target);
            }
            target.push(REDACTED);
            changed = true;
            break;
          }
          const entry = value[i];
          const next = walk(entry, inError, depth + 1);
          changed ||= didChange(entry, next);
          if (next === entry) continue;
          try {
            target[i] = next;
          } catch {
            target = value.slice();
            visited.set(value, target);
            target[i] = next;
          }
        }
        if (!changed) {
          visited.set(value, value);
          return value;
        }
        mutated.add(target);
        return target;
      }

      const fields = isError
        ? [...new Set([...CORE_ERROR_FIELDS, ...Object.getOwnPropertyNames(value)])]
        : Object.keys(value);
      if (!isError && inError && fields.length > budget.remaining) return REDACTED;

      const needsClone =
        Object.isFrozen(value) ||
        fields.some((f) => {
          const d = Object.getOwnPropertyDescriptor(value, f);
          return d != null && (!d.configurable || ('value' in d && !d.writable));
        });
      let target = needsClone ? cloneObject(value) : value;
      visited.set(value, target);
      let wrote = false;
      let changed = false;
      for (const field of fields) {
        const desc = Object.getOwnPropertyDescriptor(value, field);
        const core = isError && CORE_ERROR_FIELDS.includes(field);
        const safeField = core ? field : redactText(field);
        const renamed = safeField !== field;
        const over = childInError && !core && budget.remaining-- <= 0;
        const isGetter = !(desc != null && 'value' in desc);
        if (!over && isGetter && desc?.get == null && !(core && field in value)) continue;
        let raw: unknown;
        if (!over) {
          try {
            if (!isGetter) raw = desc.value;
            else raw = desc?.get ? desc.get.call(value) : (value as Record<string, unknown>)[field];
          } catch {
            continue;
          }
        }
        const next = over ? REDACTED : walk(raw, childInError, depth + 1, core);
        const fieldChanged = over || renamed || didChange(raw, next);
        if (!fieldChanged) continue;
        changed = true;
        if (!over && !renamed && next === raw && !isGetter) continue;
        wrote = true;
        const enumerable = desc?.enumerable ?? !core;
        if (!writeField(target, field, safeField, next, enumerable)) {
          if (target === value) {
            target = cloneObject(value);
            visited.set(value, target);
          }
          writeField(target, field, safeField, next, enumerable);
        }
      }
      if (!wrote) {
        visited.set(value, value);
        if (changed) mutated.add(value);
        return value;
      }
      mutated.add(target);
      return target;
    }

    return walk(root, false, 0);
  };
}
