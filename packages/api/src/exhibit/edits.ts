import type { Position } from './position';
import { createLocator } from './position';

export interface EditLimits {
  /** Edits in one call. */
  edits: number;
  /** Bytes of `old_text` in one call. */
  oldTextBytes: number;
}

export const EDIT_LIMITS: Readonly<EditLimits> = { edits: 64, oldTextBytes: 64 * 1024 };
const MAX_LOCATIONS = 5;
const MAX_EXCERPT = 160;
/** Characters shown before a match when its line is too long to show whole. */
const EXCERPT_LEAD = 40;
/** Pieces collected before they are joined, so a replacement never holds millions of them. */
const JOIN_BATCH = 4096;
const LONE_SURROGATE = /\p{Surrogate}/u;

export interface ArtifactEdit {
  path: string;
  old_text: string;
  new_text: string;
  /** Replaces every match instead of requiring exactly one. */
  replace_all?: boolean;
}

export interface EditLocation {
  line: number;
  text: string;
}

export type EditFailure = { edit: number; path: string } & (
  | { reason: 'empty_old_text' | 'no_change' | 'not_found' | 'file_not_found' | 'binary_file' }
  | { reason: 'ambiguous'; matches: number; locations: EditLocation[] }
  | { reason: 'file_too_large'; size: number; limit: number }
);

export type EditError =
  | { code: 'too_many_edits'; limit: number }
  | { code: 'old_text_too_large'; limit: number }
  | { code: 'edits_failed'; failed: EditFailure[] };

export interface EditInput {
  /** Text of every file the edits name, by path. */
  sources: ReadonlyMap<string, string>;
  /** Files that exist but hold no text. */
  binary?: ReadonlySet<string>;
  edits: readonly ArtifactEdit[];
  /** Bytes one edited file may have. */
  fileSize: number;
  limits?: Partial<EditLimits>;
}

export type EditResult =
  /** Only files whose text differs from what it was. */
  { ok: true; files: Map<string, string> } | { ok: false; error: EditError };

interface Draft {
  text: string;
  crlf: boolean;
}

const unifyLines = (text: string): string => text.replace(/\r\n/g, '\n');

/** Windows line endings come back only if the file used nothing else. */
const usesCrlf = (text: string): boolean => text.includes('\r\n') && !/(?:^|[^\r])\n/.test(text);

/** Bytes the text has once its line endings are restored. */
function storedSize(text: string, crlf: boolean): number {
  let size = Buffer.byteLength(text, 'utf8');
  for (let at = crlf ? text.indexOf('\n') : -1; at !== -1; at = text.indexOf('\n', at + 1)) {
    size++;
  }
  return size;
}

const restoreLines = ({ text, crlf }: Draft): string => (crlf ? text.replace(/\n/g, '\r\n') : text);

/**
 * Calls `visit` with the start of every match, overlapping ones included.
 *
 * Knuth-Morris-Pratt: time is linear in the text whatever the pattern. `indexOf` can be
 * quadratic on repetitive input, and both strings come from a model or another user.
 */
function eachMatch(text: string, pattern: string, visit: (index: number) => void): void {
  const size = pattern.length;
  const fallback = new Uint32Array(size);
  for (let i = 1, matched = 0; i < size; i++) {
    const code = pattern.charCodeAt(i);
    while (matched > 0 && pattern.charCodeAt(matched) !== code) {
      matched = fallback[matched - 1];
    }
    if (pattern.charCodeAt(matched) === code) {
      matched++;
    }
    fallback[i] = matched;
  }
  for (let i = 0, matched = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    while (matched > 0 && pattern.charCodeAt(matched) !== code) {
      matched = fallback[matched - 1];
    }
    if (pattern.charCodeAt(matched) === code) {
      matched++;
    }
    if (matched === size) {
      visit(i - size + 1);
      matched = fallback[matched - 1];
    }
  }
}

function excerpt(text: string, index: number, { column }: Position): string {
  const start = index - (column - 1);
  const newline = text.indexOf('\n', index);
  const end = newline === -1 ? text.length : newline;
  if (end - start <= MAX_EXCERPT) {
    return text.slice(start, end);
  }
  const from = Math.max(start, index - EXCERPT_LEAD);
  return text.slice(from, Math.min(end, from + MAX_EXCERPT));
}

function describe(text: string, indexes: readonly number[]): EditLocation[] {
  const locate = createLocator(text);
  return indexes.map((index) => {
    const position = locate(index);
    return { line: position.line, text: excerpt(text, index, position) };
  });
}

function splice(text: string, starts: readonly number[], length: number, insert: string): string {
  const joined: string[] = [];
  let pieces: string[] = [];
  let cursor = 0;
  for (const start of starts) {
    pieces.push(text.slice(cursor, start), insert);
    cursor = start + length;
    if (pieces.length >= JOIN_BATCH) {
      joined.push(pieces.join(''));
      pieces = [];
    }
  }
  pieces.push(text.slice(cursor));
  joined.push(pieces.join(''));
  return joined.join('');
}

type EditOutcome =
  | { text: string }
  | { reason: 'no_change' | 'not_found' }
  | { reason: 'ambiguous'; matches: number; locations: EditLocation[] }
  | { reason: 'file_too_large'; size: number; limit: number };

function applyEdit({ text, crlf }: Draft, edit: ArtifactEdit, limit: number): EditOutcome {
  const before = unifyLines(edit.old_text);
  const after = unifyLines(edit.new_text);
  if (before === after) {
    return { reason: 'no_change' };
  }
  /** Stored text never has half a character, and matching one would cut a whole one in two. */
  if (LONE_SURROGATE.test(before)) {
    return { reason: 'not_found' };
  }

  const starts: number[] = [];
  const first: number[] = [];
  let matches = 0;
  let end = 0;
  eachMatch(text, before, (index) => {
    matches++;
    if (first.length < MAX_LOCATIONS) {
      first.push(index);
    }
    if (edit.replace_all === true && index >= end) {
      starts.push(index);
      end = index + before.length;
    }
  });
  if (matches === 0) {
    return { reason: 'not_found' };
  }
  if (edit.replace_all !== true && matches > 1) {
    return { reason: 'ambiguous', matches, locations: describe(text, first) };
  }

  const targets = edit.replace_all === true ? starts : first;
  /** Known before any text is built: a short match with a long replacement can ask for gigabytes. */
  const size =
    storedSize(text, crlf) + targets.length * (storedSize(after, crlf) - storedSize(before, crlf));
  if (size > limit) {
    return { reason: 'file_too_large', size, limit };
  }
  return { text: splice(text, targets, before.length, after) };
}

/**
 * Applies exact replacements to a set of files, all or nothing.
 *
 * Edits run in order, each on the result of the ones before. One that fails is skipped, so
 * a single answer names everything that has to be corrected. Matching ignores the difference
 * between Windows and Unix line endings and nothing else.
 */
export function applyEdits(input: EditInput): EditResult {
  const { sources, binary, edits, fileSize } = input;
  const limits = { ...EDIT_LIMITS, ...input.limits };
  if (edits.length > limits.edits) {
    return { ok: false, error: { code: 'too_many_edits', limit: limits.edits } };
  }
  let oldBytes = 0;
  for (const edit of edits) {
    oldBytes += Buffer.byteLength(edit.old_text, 'utf8');
    if (oldBytes > limits.oldTextBytes) {
      return { ok: false, error: { code: 'old_text_too_large', limit: limits.oldTextBytes } };
    }
  }
  const empty = edits.flatMap(({ path, old_text }, edit): EditFailure[] =>
    old_text.length === 0 ? [{ edit, path, reason: 'empty_old_text' }] : [],
  );
  if (empty.length > 0) {
    return { ok: false, error: { code: 'edits_failed', failed: empty } };
  }

  const drafts = new Map<string, Draft>();
  const failed: EditFailure[] = [];
  edits.forEach((change, edit) => {
    const { path } = change;
    const source = sources.get(path);
    if (source === undefined) {
      failed.push({ edit, path, reason: binary?.has(path) ? 'binary_file' : 'file_not_found' });
      return;
    }
    const draft = drafts.get(path) ?? { text: unifyLines(source), crlf: usesCrlf(source) };
    drafts.set(path, draft);
    const outcome = applyEdit(draft, change, fileSize);
    if ('reason' in outcome) {
      failed.push({ edit, path, ...outcome });
      return;
    }
    draft.text = outcome.text;
  });
  if (failed.length > 0) {
    return { ok: false, error: { code: 'edits_failed', failed } };
  }

  const files = new Map<string, string>();
  for (const [path, draft] of drafts) {
    const text = restoreLines(draft);
    if (text !== sources.get(path)) {
      files.set(path, text);
    }
  }
  return { ok: true, files };
}
