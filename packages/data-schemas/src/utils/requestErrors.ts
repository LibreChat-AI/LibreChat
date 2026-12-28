const ADDRESS_PATTERN = /(URL that includes credentials: )[^\s"\\]+/g;

/**
 * The short form of the libraries' request errors, in plain text or escaped inside a stored
 * payload. Only a whole sentence matches, so other text that starts the same way stays as written.
 */
export const REQUEST_ERROR_PATTERNS: readonly RegExp[] = [
  /(Headers\.(?:append|set): \\*")(?:(?!Headers\.(?:append|set): )[\s\S])*?(?=(?<!\\)\\*" is an invalid header value)/g,
  ADDRESS_PATTERN,
];

/**
 * For text that is an error as a whole, complete or not: the short form then runs to the end of the
 * text, or to where the serialized payload around it closes.
 */
const CUT_ERROR_PATTERNS: readonly RegExp[] = [
  /(Headers\.(?:append|set): \\*")[\s\S]*?(?=(?<!\\)\\*" is an invalid header value|(?<!\\)(?:\\\\)*"\}$|$)/g,
  ADDRESS_PATTERN,
];

const MARKERS = ['Headers.', 'includes credentials: '];

function shorten(text: string, patterns: readonly RegExp[]): string {
  if (!MARKERS.some((marker) => text.includes(marker))) {
    return text;
  }
  return patterns.reduce((current, pattern) => current.replace(pattern, '$1[REDACTED]'), text);
}

/** For any text: what a person or a tool wrote, a prompt, a reply. */
export function shortenRequestErrors(text: string): string {
  return shorten(text, REQUEST_ERROR_PATTERNS);
}

/** For an error message, an error part, a failed run's status or an error log. */
export function shortenErrorText(text: string): string {
  return shorten(text, CUT_ERROR_PATTERNS);
}

function isWalkable(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

/** Gives every string of a content tree its short form, in place. */
function shortenWithin(node: Record<string, unknown>, inError = false): void {
  const isError = inError || node.type === 'error';
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (typeof value === 'string') {
      const safe = isError ? shortenErrorText(value) : shortenRequestErrors(value);
      if (safe !== value) {
        node[key] = safe;
      }
    } else if (isWalkable(value)) {
      shortenWithin(value, isError);
    }
  }
}

/** Parts that carry what a request or a tool reported, as opposed to what someone wrote. */
const REPORTING_PARTS = new Set(['error', 'tool_call']);

/**
 * For the result of a message query: one message, a list of them, or none. What a person or a model
 * wrote stays as written: only failed messages, error parts and tool results take the short form.
 */
export function shortenStoredErrors(result: unknown): void {
  const messages = Array.isArray(result) ? result : [result];
  for (const message of messages) {
    if (message == null || typeof message !== 'object') {
      continue;
    }
    const record = message as {
      text?: unknown;
      error?: unknown;
      content?: unknown;
      isCreatedByUser?: unknown;
      subagentActivity?: unknown;
      subagentTranscript?: unknown;
      subagentActivityProjection?: unknown;
      subagentActivityProjectionJson?: unknown;
    };
    if (record.isCreatedByUser === true) {
      continue;
    }
    const failed = record.error === true;
    if (failed && typeof record.text === 'string') {
      /** Without content parts the row is only its error; with them, its text may be an answer. */
      const answered = Array.isArray(record.content) && record.content.length > 0;
      const safe = answered ? shortenRequestErrors(record.text) : shortenErrorText(record.text);
      if (safe !== record.text) {
        record.text = safe;
      }
    }
    for (const parts of [record.content, record.subagentActivity]) {
      for (const part of Array.isArray(parts) ? parts : []) {
        if (isWalkable(part) && (failed || REPORTING_PARTS.has(String(part.type)))) {
          shortenWithin(part);
        }
      }
    }
    /** A child run's own record of what its tools and requests reported. */
    for (const kept of [record.subagentTranscript, record.subagentActivityProjection]) {
      if (isWalkable(kept)) {
        shortenWithin(kept);
      }
    }
    if (typeof record.subagentActivityProjectionJson === 'string') {
      record.subagentActivityProjectionJson = shortenRequestErrors(
        record.subagentActivityProjectionJson,
      );
    }
  }
}
