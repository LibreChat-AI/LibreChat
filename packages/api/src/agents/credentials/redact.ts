import { AsyncLocalStorage } from 'node:async_hooks';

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
  const forms = values
    .flatMap((value) => {
      const trimmed = value.trim();
      return trimmed === value ? [value] : [value, trimmed];
    })
    .filter((value) => value.length >= MIN_LENGTH)
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      return [
        value,
        json,
        json.replace(/[<>&]/g, (ch) => `\\u00${ch.charCodeAt(0).toString(16)}`),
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

/** Replaces values in a text, or in place in an object. */
export type Redactor = (value: unknown) => unknown;

/**
 * Replaces the given values wherever they appear in what a tool returns or throws. Objects are
 * changed in place, so one that appears twice or holds itself is covered as well, and a result
 * without any of the values costs no copy. Bytes are left as they are.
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

  function redactFields(value: object, fields: readonly string[], seen: WeakSet<object>): void {
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (descriptor == null || !('value' in descriptor)) continue;
      const next = walk(descriptor.value, seen);
      if (next !== descriptor.value) {
        Object.defineProperty(value, field, { ...descriptor, value: next });
      }
    }
  }

  function walk(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return redactText(value);
    if (value == null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        const next = walk(entry, seen);
        if (next !== entry) value[index] = next;
      });
      return value;
    }
    /** An error of an HTTP client also holds its live request, which is not part of any result. */
    const fields = value instanceof Error ? ['message', 'stack', 'cause'] : Object.keys(value);
    redactFields(value, fields, seen);
    return value;
  }

  if (forms.length === 0) return (value) => value;
  return (value) => walk(value, new WeakSet());
}

const activeRedactor = new AsyncLocalStorage<Redactor>();

/** Runs `fn` with `redact` active so provider texts logged during a tool call use the same cleaner. */
export function withRedactor<T>(redact: Redactor, fn: () => T): T {
  const outer = activeRedactor.getStore();
  const combined: Redactor = outer ? (value) => outer(redact(value)) : redact;
  return activeRedactor.run(combined, fn);
}

/** The redactor active in the current guarded tool call, if any. */
export function getActiveRedactor(): Redactor | undefined {
  return activeRedactor.getStore();
}
