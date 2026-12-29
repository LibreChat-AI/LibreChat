import { types } from 'node:util';

/** Shorter values would also match ordinary text. */
const MIN_LENGTH = 8;

export const REDACTED = '[secret]';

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
  const expanded = values.flatMap((value) => {
    const trimmed = value.trim();
    return trimmed !== value && trimmed.length >= MIN_LENGTH ? [value, trimmed] : [value];
  });
  const forms = expanded
    .filter((value) => value.length >= MIN_LENGTH)
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      const htmlJson = json.replace(/[<>&]/g, (ch) => `\\u00${ch.charCodeAt(0).toString(16)}`);
      return [
        value,
        json,
        htmlJson,
        encodeURI(value),
        encodeURIComponent(value),
        new URLSearchParams([['', value]]).toString().slice(1),
        ...getBase64Forms(value),
      ];
    });
  return [...new Set(forms)]
    .filter((form) => form.length >= MIN_LENGTH)
    .sort((left, right) => right.length - left.length);
}

export type Redactor = (value: unknown) => unknown;

const liveFields = new Set(['request', 'response', 'socket', 'config']);
const errorAccessors = new Set(['message', 'stack', 'cause', 'errors']);

/** Results belong to the caller. Error payloads can share objects with caches and live requests. */
export function createRedactor(values: readonly string[]): Redactor {
  const forms = getForms(values);
  if (!forms.length) return (value) => value;

  function redactText(text: string): string {
    let result = text;
    for (const form of forms) {
      if (result.includes(form)) result = result.replaceAll(form, () => REDACTED);
    }
    return result;
  }

  return (root) => {
    if (typeof root === 'string') return redactText(root);
    const results = new WeakMap<object, object>();
    const copies = new WeakMap<object, object>();
    const pending: { source: object; target: object; attached: boolean }[] = [];

    function visit(value: unknown, attached: boolean): unknown {
      if (typeof value === 'string') return redactText(value);
      if (value == null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;

      const error = value instanceof Error || types.isNativeError(value);
      attached ||= error;
      const seen = attached ? copies : results;
      const existing = seen.get(value);
      if (existing) return existing;

      let target = value;
      if (error) {
        target = Object.setPrototypeOf(new Error(), Object.getPrototypeOf(value));
        Reflect.deleteProperty(target, 'stack');
      } else if (attached || Object.isFrozen(value)) {
        const proto = Object.getPrototypeOf(value);
        if (Array.isArray(value)) target = new Array(value.length);
        else if (proto === null || proto === Object.prototype) target = Object.create(proto);
        else return value;
      }
      seen.set(value, target);
      pending.push({ source: value, target, attached });
      return target;
    }

    const output = visit(root, false);
    while (pending.length) {
      const { source, target, attached } = pending.pop()!;
      const error = attached && (source instanceof Error || types.isNativeError(source));
      for (const key of error ? Reflect.ownKeys(source) : Object.keys(source)) {
        if (error && typeof key === 'string' && liveFields.has(key)) continue;
        const field = Object.getOwnPropertyDescriptor(source, key);
        if (!field) continue;
        let raw: unknown;
        if ('value' in field) {
          raw = field.value;
        } else {
          if (!error || typeof key !== 'string' || !errorAccessors.has(key)) continue;
          try {
            raw = field.get?.call(source);
          } catch {
            continue;
          }
        }
        const next =
          error && (key === 'code' || key === 'status' || key === 'name')
            ? raw
            : visit(raw, attached);
        if (target === source) {
          if (next !== raw && (field.writable || field.configurable)) {
            Object.defineProperty(target, key, { ...field, value: next });
          }
          continue;
        }
        let name = key;
        if (attached && typeof key === 'string') {
          const base = error && errorAccessors.has(key) ? key : redactText(key);
          name = base;
          for (let n = 2; Object.prototype.hasOwnProperty.call(target, name); n++) {
            name = base + '#' + n;
          }
        }
        Object.defineProperty(target, name, {
          value: next,
          writable: true,
          configurable: true,
          enumerable: field.enumerable,
        });
      }
    }
    return output;
  };
}
