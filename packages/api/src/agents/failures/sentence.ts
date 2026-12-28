import { redactKeys } from '@librechat/data-schemas';
import { stripLangChainTroubleshootingUrl } from 'librechat-data-provider';
import { getProviderStatus } from '~/utils/errors';

/** A longer body is left as it is, so reading one never costs more than cutting it did. */
const MAX_BODY_CHARS = 32 * 1024;
/** How much of a longer one is kept, far past the longest text a failure shows. */
const MAX_LONG_CHARS = 4 * MAX_BODY_CHARS;
/** Read past that cut, so a key lying across it is removed before the text is shortened. */
const KEY_MARGIN = 4096;

const GOOGLE_PREFIX = '[GoogleGenerativeAI Error]: ';
/** Vertex states the status in a sentence of its own, with the response body after it if any. */
const VERTEX_BODY = /^Google request failed with status code (\d{3})(?::(?:\s+|$)|$)/;
/** What Google's own transport writes when the response holds no message, as a gateway page does. */
const GOOGLE_STATUS_LINE = /^Google request failed: \d{3}(?: [A-Za-z' -]+)?$/;
/** OpenAI and Anthropic open their messages with the status. */
const STATUS_PREFIX = /^(\d{3})(?:\s+|$)/;
/** What the SDKs write themselves when there is nothing in the response to quote. */
const NOTHING_SAID = new Set(['status code (no body)', '(no status code or body)', 'UnknownError']);
/** The AWS SDK's report that it could not parse a response, which quotes its first characters. */
const UNPARSED = 'Deserialization error: to see the raw response';
const HTML_PAGE = /^<(?:!doctype html|html)\b/i;

/** A provider's `code` or `type` for a rate or spending limit, read where there is no status. */
const RATE_LIMIT_CODES = new Set(['rate_limit_error', 'rate_limit_exceeded', 'insufficient_quota']);
const RATE_LIMIT_NAME = 'ThrottlingException';

function read(value: unknown, property: string): unknown {
  if (value == null || typeof value !== 'object') {
    return undefined;
  }
  try {
    return Reflect.get(value, property);
  } catch {
    return undefined;
  }
}

/** Whether a failed model call was turned down for a rate or spending limit. */
export function isProviderRateLimit(error: unknown): boolean {
  const status = getProviderStatus(error);
  if (status != null && status >= 400) {
    return status === 429;
  }
  const named = [read(error, 'code'), read(error, 'type')];
  return (
    named.some((code) => typeof code === 'string' && RATE_LIMIT_CODES.has(code)) ||
    read(error, 'name') === RATE_LIMIT_NAME
  );
}

function getText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * The sentence a JSON error body carries, or `undefined` for any other text. `fromResponse` says
 * the text is known to be a response body, where a bare `message` or `error` string is the
 * provider's too; elsewhere only the `error.message` envelope is, so that no payload of our own
 * is taken apart.
 */
function readBody(body: string, fromResponse: boolean): string | undefined {
  const first = body[0];
  if (first !== '{' && first !== '[' && first !== '"') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'string') {
      return getText(parsed);
    }
    const payload: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = read(payload, 'error');
    const message = getText(read(error, 'message'));
    if (message != null || !fromResponse) {
      return message;
    }
    /** Beside a `message`, `error` only names the status (`Too Many Requests`). */
    const note = read(payload, 'message');
    if (note != null) {
      return getText(note);
    }
    /** A single word is a code, not an explanation. */
    const reason = getText(error);
    return reason != null && /\s/.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How a leading status is dropped: `echoed` only when the number repeats the error's status,
 * `any` when the library already said the number is one.
 */
export type StatusDrop = 'echoed' | 'any';

/**
 * The provider's own sentence out of what its library threw: the library's prefix and the JSON
 * around the sentence are dropped, with the status that preceded them. Text in a shape this does
 * not know is returned as it came, keeping its status unless `drop` asks otherwise, and
 * `undefined` means there is nothing of the provider's to read (an HTML page, no body).
 */
function readSentence(raw: string, status?: number, drop?: StatusDrop): string | undefined {
  if (raw.length > MAX_BODY_CHARS) {
    /** Only the start is read, past what a library writes in front of the body. */
    const start = raw
      .slice(0, 128)
      .trimStart()
      .replace(GOOGLE_PREFIX, '')
      .replace(VERTEX_BODY, '')
      .replace(STATUS_PREFIX, '');
    if (HTML_PAGE.test(start)) {
      return undefined;
    }
    const long = raw.slice(0, MAX_LONG_CHARS + KEY_MARGIN);
    return drop != null ? long.replace(STATUS_PREFIX, '') : long;
  }
  if (raw.includes(UNPARSED)) {
    return undefined;
  }
  let text = stripLangChainTroubleshootingUrl(raw).trim();
  if (text.startsWith(GOOGLE_PREFIX)) {
    text = text.slice(GOOGLE_PREFIX.length).trim();
  }
  const vertex = VERTEX_BODY.exec(text);
  if (vertex != null) {
    const body = text.slice(vertex[0].length).trim();
    if (body === '' || HTML_PAGE.test(body)) {
      return undefined;
    }
    return readBody(body, true) ?? (drop != null ? body : text);
  }
  const prefix = STATUS_PREFIX.exec(text);
  const body = prefix == null ? text : text.slice(prefix[0].length).trim();
  const silent = body === '' || NOTHING_SAID.has(body) || GOOGLE_STATUS_LINE.test(body);
  if (silent || HTML_PAGE.test(body)) {
    return undefined;
  }
  const fromResponse = prefix != null && (status == null || Number(prefix[1]) === status);
  /** With no status to compare, only `429` is taken for one: a sentence may open with a number. */
  const echoed = prefix != null && Number(prefix[1]) === (status ?? 429);
  const dropped = prefix != null && (drop === 'any' || (drop === 'echoed' && echoed));
  return readBody(body, fromResponse) ?? (dropped ? body : text);
}

/**
 * The provider's sentence as it may be shown or saved. A provider or gateway can repeat a key in
 * it, so keys are removed here, before any caller cuts it to length.
 */
export function getProviderSentence(
  raw: string,
  status?: number,
  drop?: StatusDrop,
): string | undefined {
  const sentence = readSentence(raw, status, drop);
  return sentence == null ? undefined : redactKeys(sentence).slice(0, MAX_LONG_CHARS);
}
