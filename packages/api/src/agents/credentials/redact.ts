import { EventEmitter } from 'node:events';

/** Shorter values would also match ordinary text. */
const MIN_LENGTH = 8;
/** Long enough not to collide with ordinary words or dates even with a single character class. */
const STRONG_MIN_LENGTH = 16;

export const REDACTED = '[secret]';

const MAX_ERROR_NODES = 10_000;
const MAX_ERROR_DEPTH = 64;
const MAX_ERROR_BYTES = 10 * 1024 * 1024;
const CORE_ERROR_FIELDS = ['name', 'code', 'status', 'message', 'stack', 'cause', 'errors'];

function countCharClasses(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[^a-zA-Z0-9]/.test(value)) classes++;
  return classes;
}

/** Values long enough or varied enough not to collide with ordinary words or dates. */
export const isStrongSecret = (value: string): boolean =>
  value.length >= STRONG_MIN_LENGTH || (value.length >= MIN_LENGTH && countCharClasses(value) >= 2);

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

/** Live runtime handles (sockets, HTTP requests, streams, signals) are not error payloads. */
const isLiveHandle = (value: object): boolean =>
  value instanceof EventEmitter ||
  value instanceof Promise ||
  (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal);

const isErrorObject = (value: unknown): value is Error =>
  value instanceof Error ||
  (typeof (Error as { isError?: (v: unknown) => boolean }).isError === 'function' &&
    (Error as { isError: (v: unknown) => boolean }).isError(value));

/** Clones a frozen or non-configurable object while keeping its prototype, Error slot, and own symbols. */
function cloneObject(value: object): object {
  const proto = Object.getPrototypeOf(value) as object | null;
  const isError = isErrorObject(value);
  const clone: object = isError ? Object.setPrototypeOf(new Error(), proto) : Object.create(proto);
  if (isError) {
    Reflect.deleteProperty(clone, 'stack');
    Reflect.deleteProperty(clone, 'message');
  }
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d) continue;
    if (key === 'stack' && isError && !('value' in d)) {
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
): string | null {
  try {
    if (to !== from && !Reflect.deleteProperty(target, from)) return null;
    let key = to;
    for (let n = 2; to !== from && Object.prototype.hasOwnProperty.call(target, key); n++) {
      key = `${to}#${n}`;
    }
    Object.defineProperty(target, key, { value, writable: true, enumerable, configurable: true });
    return key;
  } catch {
    return null;
  }
}

/** Replaces values in a text, or in place in an object. */
export type Redactor = (value: unknown) => unknown;

const strictRedactors = new WeakMap<Redactor, Redactor>();

/** Returns the stricter twin of a redactor (skipping short plain words and dates). */
export const getStrictRedactor = (redact: Redactor): Redactor =>
  strictRedactors.get(redact) ?? redact;

type Frame =
  | {
      kind: 'array';
      orig: unknown[];
      target: unknown[];
      inError: boolean;
      depth: number;
      index: number;
      mutated: boolean;
      parent?: Frame;
      onMutate?: (target: object) => void;
    }
  | {
      kind: 'object';
      orig: object;
      target: object;
      isError: boolean;
      childInError: boolean;
      depth: number;
      fields: string[];
      index: number;
      mutated: boolean;
      parent?: Frame;
      onMutate?: (target: object) => void;
    };

/**
 * Replaces the given values wherever they appear in what a tool returns or throws. Objects are
 * changed in place, so one that appears twice or holds itself is covered as well, and a result
 * without any of the values costs no copy. Bytes outside errors are left as they are.
 */
export function createRedactor(values: readonly string[]): Redactor {
  const forms = getForms(values);
  if (forms.length === 0) return (value) => value;
  const strong = values.filter(isStrongSecret);
  const strictForms = strong.length === values.length ? forms : getForms(strong);

  function redactWith(text: string, list: readonly string[]): string {
    let result = text;
    for (const form of list) {
      if (result.includes(form)) result = result.replaceAll(form, () => REDACTED);
    }
    return result;
  }

  const redactText = (text: string): string => redactWith(text, forms);
  const strictRedactText = (text: string): string =>
    strictForms.length === 0 ? text : redactWith(text, strictForms);

  const redact: Redactor = (root) => {
    if (typeof root === 'string') return redactText(root);
    if (root == null || typeof root !== 'object') return root;

    const seen = new WeakMap<object, unknown>();
    const seenInError = new WeakMap<object, unknown>();
    const watchers = new Map<object, Array<(replacement: object) => void>>();
    const pendingNotifies: Array<() => void> = [];
    let flushingNotifies = false;
    const budget = { remaining: MAX_ERROR_NODES };
    const stack: Frame[] = [];
    let output: unknown = root;

    const markMutated = (frame: Frame): void => {
      let cur: Frame | undefined = frame;
      while (cur && !cur.mutated) {
        cur.mutated = true;
        cur = cur.parent;
      }
    };

    const flushNotifies = (): void => {
      if (flushingNotifies) return;
      flushingNotifies = true;
      try {
        for (let i = 0; i < pendingNotifies.length; i++) {
          pendingNotifies[i]();
        }
      } finally {
        pendingNotifies.length = 0;
        flushingNotifies = false;
      }
    };

    const ensureMutable = (frame: Frame): void => {
      if (frame.target !== frame.orig) return;
      const clone = frame.kind === 'array' ? frame.orig.slice() : cloneObject(frame.orig);
      frame.target = clone;
      const inErr = frame.kind === 'array' ? frame.inError : frame.childInError;
      const visited = inErr ? seenInError : seen;
      visited.set(frame.orig, clone);
      const list = watchers.get(frame.orig);
      if (list) {
        watchers.delete(frame.orig);
        for (const notify of list) pendingNotifies.push(() => notify(clone));
        flushNotifies();
      }
    };

    const setArraySlot = (frame: Extract<Frame, { kind: 'array' }>, i: number, val: unknown) => {
      markMutated(frame);
      try {
        frame.target[i] = val;
      } catch {
        ensureMutable(frame);
        frame.target[i] = val;
      }
    };

    const setObjectSlot = (
      frame: Extract<Frame, { kind: 'object' }>,
      from: string,
      to: string,
      val: unknown,
      enumerable: boolean,
    ): string => {
      markMutated(frame);
      if (from === to && from !== '__proto__' && !frame.isError) {
        try {
          (frame.target as Record<string, unknown>)[to] = val;
          return to;
        } catch {
          // Fall through to clone + defineProperty
        }
      }
      const written = writeField(frame.target, from, to, val, enumerable);
      if (written != null) return written;
      ensureMutable(frame);
      return writeField(frame.target, from, to, val, enumerable) ?? to;
    };

    const enqueue = (
      value: unknown,
      inError: boolean,
      depth: number,
      isCore: boolean,
      parent: Frame | undefined,
      attach: (next: unknown) => void,
      onMutate?: (target: object) => void,
    ): void => {
      if (typeof value === 'string') {
        const next = redactText(value);
        if (next !== value) attach(next);
        return;
      }
      if (value == null || typeof value !== 'object') return;
      if (ArrayBuffer.isView(value)) {
        if (!inError) return;
        if (value.byteLength > MAX_ERROR_BYTES) {
          attach(REDACTED);
          return;
        }
        const text = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
        const next = redactText(text);
        if (next === text) return;
        attach(Buffer.isBuffer(value) ? Buffer.from(next, 'utf8') : new TextEncoder().encode(next));
        return;
      }
      if (value instanceof URL) {
        const next = redactText(value.href);
        if (next !== value.href) attach(next);
        return;
      }
      if (isLiveHandle(value)) return;

      const isError = isErrorObject(value);
      const childInError = inError || isError;
      const visited = childInError ? seenInError : seen;
      if (visited.has(value)) {
        const existing = visited.get(value);
        if (existing !== value) attach(existing);
        const list = watchers.get(value);
        if (list) list.push((rep) => attach(rep));
        return;
      }
      if (inError && (depth >= MAX_ERROR_DEPTH || (!isCore && budget.remaining-- <= 0))) {
        attach(REDACTED);
        return;
      }

      if (Array.isArray(value)) {
        visited.set(value, value);
        watchers.set(value, [(rep) => attach(rep)]);
        stack.push({
          kind: 'array',
          orig: value,
          target: value,
          inError,
          depth,
          index: 0,
          mutated: false,
          parent,
          onMutate,
        });
        return;
      }

      const fields = isError
        ? [...new Set([...CORE_ERROR_FIELDS, ...Object.getOwnPropertyNames(value)])]
        : Object.keys(value);
      if (!isError && inError && fields.length > budget.remaining) {
        attach(REDACTED);
        return;
      }
      visited.set(value, value);
      watchers.set(value, [(rep) => attach(rep)]);
      stack.push({
        kind: 'object',
        orig: value,
        target: value,
        isError,
        childInError,
        depth,
        fields,
        index: 0,
        mutated: false,
        parent,
        onMutate,
      });
    };

    enqueue(root, false, 0, false, undefined, (next) => {
      output = next;
    });

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.kind === 'array') {
        if (frame.index >= frame.orig.length) {
          stack.pop();
          if (frame.mutated && frame.onMutate) frame.onMutate(frame.target);
          continue;
        }
        const i = frame.index++;
        if (frame.inError && budget.remaining-- <= 0) {
          markMutated(frame);
          try {
            frame.target.length = i;
          } catch {
            ensureMutable(frame);
            frame.target.length = i;
          }
          frame.target.push(REDACTED);
          frame.index = frame.orig.length;
          continue;
        }
        const entry = frame.orig[i];
        if (typeof entry === 'string') {
          const next = redactText(entry);
          if (next !== entry) setArraySlot(frame, i, next);
          continue;
        }
        if (entry != null && typeof entry === 'object') {
          enqueue(entry, frame.inError, frame.depth + 1, false, frame, (next) =>
            setArraySlot(frame, i, next),
          );
        }
        continue;
      }

      if (frame.index >= frame.fields.length) {
        stack.pop();
        if (frame.mutated && frame.onMutate) frame.onMutate(frame.target);
        continue;
      }
      const field = frame.fields[frame.index++];
      const desc = Object.getOwnPropertyDescriptor(frame.orig, field);
      const core = frame.isError && CORE_ERROR_FIELDS.includes(field);
      const isGetter = !(desc != null && 'value' in desc);
      /** Outside errors, skip getters just as before so lazy properties are never invoked. */
      if (!frame.childInError && isGetter) continue;

      let safeField = field;
      if (!core) {
        safeField = frame.childInError ? redactText(field) : strictRedactText(field);
      }
      const renamed = safeField !== field;
      const over = frame.childInError && !core && budget.remaining-- <= 0;
      if (!over && isGetter && desc?.get == null && !(core && field in frame.orig)) continue;

      const enumerable = desc?.enumerable ?? !core;
      if (over) {
        setObjectSlot(frame, field, safeField, REDACTED, enumerable);
        continue;
      }

      let raw: unknown;
      try {
        if (!isGetter) raw = desc.value;
        else
          raw = desc?.get
            ? desc.get.call(frame.orig)
            : (frame.orig as Record<string, unknown>)[field];
      } catch {
        continue;
      }

      if (typeof raw === 'string') {
        const next = redactText(raw);
        if (renamed || next !== raw) {
          setObjectSlot(frame, field, safeField, next, enumerable);
        }
        continue;
      }

      let destField = field;
      if (renamed) {
        destField = setObjectSlot(frame, field, safeField, raw, enumerable);
      }

      if (raw != null && typeof raw === 'object') {
        const attach = (next: unknown) => {
          destField = setObjectSlot(frame, destField, destField, next, enumerable);
        };
        const onMutate = isGetter
          ? (target: object) => {
              destField = setObjectSlot(frame, destField, destField, target, enumerable);
            }
          : undefined;
        enqueue(raw, frame.childInError, frame.depth + 1, core, frame, attach, onMutate);
      }
    }

    return output;
  };

  if (strong.length !== values.length) {
    strictRedactors.set(redact, strong.length === 0 ? (value) => value : createRedactor(strong));
  }
  return redact;
}
