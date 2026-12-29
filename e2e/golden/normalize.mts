import { createHash } from 'node:crypto';
import type { Frame } from './client.mts';
import { at, isRecord } from './json.mts';

/**
 * The one place that decides what may differ between two runs of the same case.
 *
 * - An id becomes `<kind:n>`, numbered by first appearance in the case. Two places that held the
 *   same id still hold the same name, so a lost, swapped or invented link shows.
 * - A time, a duration or a build number becomes the name of its kind. That it is there still
 *   shows.
 * - The app's own token estimate becomes `<estimate>`: it counts text that holds ids, so it moves
 *   by a few tokens. What the provider reported is kept, and zero stays zero.
 * - The bytes of a file become what a reader can check: size, pages of a PDF, and SHA-256. No
 *   recording holds encoded data, which nobody can review.
 * - What MongoDB adds to a document, and nobody reads, is dropped.
 */

/** The parent of a first message; a value with a meaning, not an id. */
const ROOT = '00000000-0000-0000-0000-000000000000';

const DROPPED = new Set(['_id', '__v', '_meiliIndex', 'contentHash']);

const TIME_KEYS =
  /^(created|updated|completed|started|ended|expires|expired|finished|received|scheduled|lastResponse|occurred|admitted|settled)(_?at)?$|(At|_at|Date)$|^(timestamp|time|date|hour)$/i;
const DURATION_KEYS = /(Ms|_ms|Duration|duration|elapsed|latency|Seconds)$/;

/** Counted by the app from text. `tokenCount` is the one stored on a message. */
const ESTIMATE_KEYS =
  /^(tokenCount|promptTokens|calibrationRatio|budgetTokens|availableForMessages|(message|prePruneContext|remainingContext|toolSchema|toolMessage|systemMessage|instruction|effectiveInstruction|dynamicInstruction|summary)Tokens)$/;

/** The same in the refusal of an empty balance, which is JSON in a string. */
const ESTIMATED = /("(?:tokenCost|promptTokens)":)\d+/g;

/** How long it ran, in what a background task says of itself. */
const ELAPSED = /(\\?"elapsed_ms\\?":)\d+/g;

const ID_KEYS =
  /^(id|.*Id|.*_id|.*Ids|streamId|thread_id|item_id|call_id|hash|idempotencyKey|deliveryId)$/;

/** Ids recognized wherever they stand, text included. */
const PATTERNS: [kind: string, pattern: RegExp][] = [
  ['id', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g],
  ['resp', /resp_[a-z0-9]{10,}/g],
  ['agent', /agent_[A-Za-z0-9_-]{16,}/g],
  ['completion', /chatcmpl-(?!golden)[A-Za-z0-9_-]{16,}/g],
  ['step', /step_[A-Za-z0-9_-]{16,}/g],
  ['item', /\b(?:msg|fc|fco|rs|reason|item)_[a-z0-9]{8,}/g],
  ['object', /\b[0-9a-f]{24}\b/g],
  ['hash', /\b[0-9a-f]{64}\b/g],
  /* Text the server encrypted: version, nonce, tag and ciphertext. */
  ['sealed', /\bv1:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}/g],
  ['path', /(?<=_sub_)[A-Za-z0-9_-]{20,}/g],
  ['name', /(?<=_img_)[A-Za-z0-9_-]{21}/g],
  ['oauth', /(?<=[?&](?:state|code_challenge)=)[A-Za-z0-9_-]{20,}/g],
];

/** A time in milliseconds at the end of an id, as in `<run>:<time>`. */
const MILLIS = /(?<=:)1\d{12}\b/g;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/** Base64 in a data URL, whatever its length, or on its own from 80 characters on. */
const ENCODED = /(?<=;base64,)[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9+/]{80,}={0,2}/g;

function describeFile(encoded: string): string {
  const bytes = Buffer.from(encoded, 'base64');
  const isPdf = bytes.subarray(0, 5).toString('latin1') === '%PDF-';
  const pages = isPdf ? (bytes.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0) : 0;
  const size = `${bytes.length} bytes${isPdf ? `, ${pages} PDF pages` : ''}`;
  return `<file: ${size}, sha256 ${createHash('sha256').update(bytes).digest('hex')}>`;
}

export class Normalizer {
  /** Longest first, so an id that contains another is replaced whole. */
  private names = new Map<string, string>();
  private counts = new Map<string, number>();
  private literals = new Map<string, string>();

  /** Gives a value the case already knows a name that says what it is. */
  name(value: string, label: string): void {
    this.names.set(value, `<${label}>`);
  }

  /** Replaces a string that is not an id, such as the server's address. */
  literal(value: string, label: string): void {
    this.literals.set(value, `<${label}>`);
  }

  apply(value: unknown): unknown {
    const plain = strip(value);
    this.collect(plain, '');
    return this.replace(plain, '');
  }

  private collect(value: unknown, key: string): void {
    if (typeof value === 'string') {
      for (const [kind, pattern] of PATTERNS) {
        for (const [found] of value.matchAll(pattern)) this.learn(found, kind);
      }
      if (ID_KEYS.test(key) && /^[A-Za-z0-9_-]{20,}$/.test(value)) this.learn(value, 'id');
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) this.collect(item, key);
      return;
    }
    if (isRecord(value)) {
      for (const [name, item] of Object.entries(value)) {
        this.collect(name, '');
        this.collect(item, name);
      }
    }
  }

  private learn(value: string, kind: string): void {
    if (value === ROOT || this.names.has(value)) return;
    /* An id seen inside a longer one that has a name already keeps the longer name. */
    const count = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, count);
    this.names.set(value, `<${kind}:${count}>`);
  }

  private replace(value: unknown, key: string): unknown {
    if (typeof value === 'string') return this.text(value, key);
    if (typeof value === 'number') {
      if (TIME_KEYS.test(key)) return '<time>';
      if (DURATION_KEYS.test(key)) return '<duration>';
      if (ESTIMATE_KEYS.test(key) && value !== 0) return '<estimate>';
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => this.replace(item, key));
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        this.text(name, ''),
        this.replace(item, rename(value, key, name)),
      ]),
    );
  }

  private text(value: string, key: string): string {
    if (TIME_KEYS.test(key) && value !== '') return '<time>';
    let out = value;
    const known = [...this.names, ...this.literals].sort(([a], [b]) => b.length - a.length);
    for (const [from, to] of known) out = out.replaceAll(from, to);
    /* After the names: a long id or encrypted text has one by now, so what is left is a file. */
    return out
      .replace(ENCODED, describeFile)
      .replace(ISO, '<time>')
      .replace(MILLIS, '<time>')
      .replace(ESTIMATED, '$1"<estimate>"')
      .replace(ELAPSED, '$1"<duration>"');
  }
}

/**
 * The key that says how to treat a value, where its own does not: counts per tool and the charge
 * for a stopped run are estimates, and a reply's `tokenCount` is not, since it was reported.
 */
function rename(parent: Record<string, unknown>, key: string, name: string): string {
  if (key === 'toolTokenCounts' || key === 'toolMessageTokenCounts') return 'tokenCount';
  if (parent.context === 'abort' && (name === 'rawAmount' || name === 'tokenValue'))
    return 'tokenCount';
  if (name === 'tokenCount' && parent.isCreatedByUser === false) return 'reported';
  return name;
}

/** Plain JSON with sorted keys, without what MongoDB adds. */
function strip(value: unknown): unknown {
  const json = JSON.stringify(value);
  return json === undefined ? null : sort(JSON.parse(json));
}

function sort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sort);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !DROPPED.has(key))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, sort(item)]),
  );
}

/**
 * Joins text that arrived in pieces: how a model's text is split into events depends on timing,
 * its place between the other events does not. Responses events also carry a running number,
 * checked here and then dropped, since it counts the pieces.
 */
export function joinText(frames: Frame[]): Frame[] {
  const out: Frame[] = [];
  let expected: number | undefined;
  for (const frame of frames) {
    const number = at(frame.data, 'sequence_number');
    if (typeof number === 'number') {
      if (expected !== undefined && number !== expected)
        throw new Error(`Event ${number} arrived where ${expected} was due`);
      expected = number + 1;
    }
    const current = isRecord(frame.data)
      ? { ...frame, data: { ...frame.data, sequence_number: undefined } }
      : frame;
    const previous = out.at(-1);
    const joined = previous && merge(previous, current);
    if (joined) out[out.length - 1] = joined;
    else out.push(current);
  }
  return out;
}

/**
 * Agents that run side by side report their context in either order, and the reply keeps the name
 * of whichever came last. Puts the reports in one order and leaves that name out.
 */
export function settleOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(settleOrder);
    const reports = (item: unknown) => at(item, 'data', 'event') === 'on_context_usage';
    for (let index = 1; index < items.length; index++) {
      const [a, b] = [items[index - 1], items[index]];
      if (reports(a) && reports(b) && JSON.stringify(a) > JSON.stringify(b))
        items.splice(index - 1, 2, b, a);
    }
    return items;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'contextUsage' && isRecord(item)
        ? { ...item, agentId: '<either agent>' }
        : settleOrder(item),
    ]),
  );
}

function merge(a: Frame, b: Frame): Frame | undefined {
  if (a.event !== b.event) return undefined;
  for (const text of PIECES) {
    const first = text.read(a.data);
    const second = text.read(b.data);
    if (first === undefined || second === undefined) continue;
    const whole = text.write(a.data, first + second);
    /* Only events that differ in nothing but their text are pieces of one text. */
    if (JSON.stringify(text.write(b.data, first + second)) === JSON.stringify(whole))
      return { ...a, data: whole };
  }
  return undefined;
}

interface Piece {
  read: (data: unknown) => string | undefined;
  write: (data: unknown, text: string) => unknown;
}

/** Where each protocol keeps a piece of text. */
const PIECES: Piece[] = [
  piece((data) => String(at(data, 'type')).endsWith('.delta'), ['delta']),
  piece(
    (data) => at(data, 'object') === 'chat.completion.chunk',
    ['choices', 0, 'delta', 'content'],
  ),
  piece(
    (data) => at(data, 'event') === 'on_message_delta',
    ['data', 'delta', 'content', 0, 'text'],
  ),
  piece(
    (data) => at(data, 'event') === 'on_reasoning_delta',
    ['data', 'delta', 'content', 0, 'think'],
  ),
  piece(
    (data) => at(data, 'event') === 'on_summarize_delta',
    ['data', 'delta', 'summary', 'content', 0, 'text'],
  ),
];

function piece(applies: (data: unknown) => boolean, path: (string | number)[]): Piece {
  return {
    read: (data) => {
      const value = applies(data) ? at(data, ...path) : undefined;
      return typeof value === 'string' ? value : undefined;
    },
    write: (data, text) => put(data, path, text),
  };
}

function put(value: unknown, [key, ...rest]: (string | number)[], text: string): unknown {
  if (key === undefined) return text;
  if (Array.isArray(value))
    return value.map((item, index) => (index === key ? put(item, rest, text) : item));
  return isRecord(value) ? { ...value, [key]: put(value[key], rest, text) } : value;
}
