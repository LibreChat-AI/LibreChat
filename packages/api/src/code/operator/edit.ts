import yaml from 'js-yaml';
import { isDeepStrictEqual } from 'node:util';
import { Document, Lexer, isCollection, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import type { Pair, YAMLMap } from 'yaml';

const PARENTS = ['endpoints', 'agents'] as const;

export type SessionValues = Record<string, unknown>;

/** The edit cannot be made without risking the rest of the file, so the caller shows the block. */
export class ConfigEditError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ConfigEditError';
  }
}

function comments(source: string): string[] {
  return [...new Lexer().lex(source)].filter((token) => token.startsWith('#')).sort();
}

function indented(text: string, indent: number): string {
  const pad = ' '.repeat(indent);
  return text
    .split('\n')
    .map((line) => (line === '' ? line : pad + line))
    .join('\n');
}

function render(contents: unknown, padded = false): string {
  const document = new Document(contents);
  return document.toString({ lineWidth: 0, flowCollectionPadding: padded }).replace(/\n+$/, '');
}

/** The pasteable form of agent settings, from the top of librechat.yaml down. */
export function renderAgents(settings: Record<string, unknown>): string {
  return render({ endpoints: { agents: settings } });
}

function findPair(map: YAMLMap, name: string): Pair | undefined {
  return map.items.find(
    (item): item is Pair => isPair(item) && isScalar(item.key) && item.key.value === name,
  );
}

function offset(node: unknown): number {
  if (!isScalar(node) || node.range == null) {
    throw new ConfigEditError('its layout is not one this command can edit');
  }
  return node.range[0];
}

function column(source: string, position: number): number {
  return position - (source.lastIndexOf('\n', position - 1) + 1);
}

function lineEnd(source: string, position: number): number {
  const end = source.indexOf('\n', position);
  return end === -1 ? source.length : end;
}

/** Changes only what differs, so comments and formatting of the other settings stay. */
function assign(map: YAMLMap, values: SessionValues, document: Document): void {
  for (const pair of [...map.items]) {
    if (isScalar(pair.key) && !((pair.key.value as string) in values)) map.delete(pair.key.value);
  }
  for (const [key, value] of Object.entries(values)) {
    const current = map.get(key, true);
    const existing = current?.toJSON();
    if (current != null && isDeepStrictEqual(existing, value)) continue;
    if (isMap(current) && value != null && typeof value === 'object' && !Array.isArray(value)) {
      assign(current, value as SessionValues, document);
      continue;
    }
    if (isSeq(current) && Array.isArray(value)) {
      value.forEach((entry, index) => {
        const item = current.items[index];
        if (isMap(item) && entry != null && typeof entry === 'object' && !Array.isArray(entry)) {
          assign(item, entry as SessionValues, document);
        } else {
          current.set(index, document.createNode(entry));
        }
      });
      current.items.splice(value.length);
      continue;
    }
    map.set(key, document.createNode(value));
  }
}

/** The parser hangs comments that follow a block on its last nested block. */
function dropTrailingComments(node: unknown): void {
  let last = node;
  while (isCollection(last)) {
    last.comment = undefined;
    const item: unknown = last.items[last.items.length - 1];
    last = isPair(item) ? item.value : item;
  }
}

function replaceSessions(source: string, pair: Pair, document: Document, next: SessionValues) {
  const start = offset(pair.key);
  const value = pair.value;
  if (!isMap(value) || value.flow || value.range == null || value.anchor != null) {
    throw new ConfigEditError('statefulCodeSessions is not written as an indented block');
  }
  const first = value.range[0];
  const lead = source.slice(start, first);
  const written = source.slice(first, value.range[2]);
  /** Blank and comment lines after the last setting stay in the file as they are. */
  const tail = /(?:\n[ \t]*(?:#[^\n]*)?)*$/.exec(written)?.[0] ?? '';
  /** Written above the first setting, so it is already part of `lead`. */
  value.commentBefore = undefined;
  dropTrailingComments(value);
  assign(value, next, document);
  const body = indented(render(value, /[[{] \S/.test(written)), column(source, first)).trimStart();
  return source.slice(0, start) + lead + body + tail + source.slice(value.range[2]);
}

/** Adds entries after the last one, in the style the list is written in. */
function extendList(source: string, pair: Pair, added: string[]): string {
  const list = pair.value;
  const last: unknown = isSeq(list) ? list.items[list.items.length - 1] : undefined;
  if (!isSeq(list) || !isScalar(last) || last.range == null) {
    throw new ConfigEditError(`${String(pair.key)} is not written as a list with entries`);
  }
  if (list.flow) {
    const end = last.range[1];
    return `${source.slice(0, end)}${added.map((entry) => `, ${entry}`).join('')}${source.slice(end)}`;
  }
  const start = last.range[0];
  const lead = source.slice(start - column(source, start), start);
  if (!/^[ \t]*-[ \t]+$/.test(lead)) {
    throw new ConfigEditError('its layout is not one this command can edit');
  }
  const end = lineEnd(source, start);
  return `${source.slice(0, end)}${added.map((entry) => `\n${lead}${entry}`).join('')}${source.slice(end)}`;
}

function insertSetting(source: string, document: Document, name: string, next: unknown): string {
  if (document.contents == null) {
    return `${source}${source === '' || source.endsWith('\n') ? '' : '\n'}${renderAgents({ [name]: next })}\n`;
  }
  if (!isMap(document.contents) || document.contents.flow) {
    throw new ConfigEditError('it is not written as indented settings');
  }
  let map: YAMLMap = document.contents;
  let depth = 0;
  let after: Pair | undefined;
  while (depth < PARENTS.length) {
    const pair = findPair(map, PARENTS[depth]);
    if (pair == null) break;
    after = pair;
    depth += 1;
    if (!isMap(pair.value)) break;
    if (pair.value.flow || pair.value.anchor != null) {
      throw new ConfigEditError(`${PARENTS[depth - 1]} is not written as an indented block`);
    }
    map = pair.value;
  }
  let block: unknown = { [name]: next };
  for (const parent of [...PARENTS].slice(depth).reverse()) block = { [parent]: block };
  if (after == null) {
    return `${source}${source.endsWith('\n') ? '' : '\n'}\n${render(block)}\n`;
  }
  const value = after.value;
  if (!isMap(value) && !(value == null || (isScalar(value) && value.value == null))) {
    throw new ConfigEditError(`${PARENTS[depth - 1]} does not hold settings`);
  }
  const start = offset(after.key);
  const first = isMap(value) ? value.items[0] : undefined;
  const indent = first == null ? column(source, start) + 2 : column(source, offset(first.key));
  const end = lineEnd(source, start);
  return `${source.slice(0, end)}\n${indented(render(block), indent)}${source.slice(end)}`;
}

function expected(source: string, name: string, next: unknown): unknown {
  const root = (yaml.load(source) ?? {}) as Record<string, unknown>;
  const endpoints = (root.endpoints ?? {}) as Record<string, unknown>;
  const agents = (endpoints.agents ?? {}) as Record<string, unknown>;
  return {
    ...root,
    endpoints: { ...endpoints, agents: { ...agents, [name]: next } },
  };
}

/**
 * Sets one setting of `endpoints.agents` in the text of librechat.yaml and leaves every other line
 * as written. The result is read back with the parser LibreChat uses: it must hold the same settings
 * apart from this one, and every comment, or nothing is returned.
 */
function editSetting(
  original: string,
  name: string,
  next: unknown,
  replace: (source: string, pair: Pair, document: Document) => string,
): string {
  const windows = original.includes('\r\n');
  const source = windows ? original.replace(/\r\n/g, '\n') : original;
  const document = parseDocument(source);
  if (document.errors.length > 0) throw new ConfigEditError('it is not valid YAML');
  let holder: unknown = document.contents;
  for (const parent of PARENTS) {
    holder = isMap(holder) ? findPair(holder, parent)?.value : undefined;
  }
  const pair = isMap(holder) ? findPair(holder, name) : undefined;
  const wanted = expected(source, name, next);
  const result =
    pair == null ? insertSetting(source, document, name, next) : replace(source, pair, document);
  let loaded: unknown;
  try {
    loaded = yaml.load(result);
  } catch {
    throw new ConfigEditError('its layout is not one this command can edit');
  }
  if (
    !isDeepStrictEqual(loaded, wanted) ||
    !isDeepStrictEqual(comments(result), comments(source))
  ) {
    throw new ConfigEditError('its layout is not one this command can edit');
  }
  return windows ? result.replace(/\n/g, '\r\n') : result;
}

export function editSessions(source: string, next: SessionValues): string {
  return editSetting(source, 'statefulCodeSessions', next, (text, pair, document) =>
    replaceSessions(text, pair, document, next),
  );
}

/** `next` is the list as written, or LibreChat's own when there is none, with entries at its end. */
export function editCapabilities(source: string, next: string[], added: string[]): string {
  if (added.length === 0) return source;
  return editSetting(source, 'capabilities', next, (text, pair) => extendList(text, pair, added));
}

/** The changed lines with two lines around them, marked like a diff. */
export function describeChange(before: string, after: string): string[] {
  const old = before.split(/\r?\n/);
  const now = after.split(/\r?\n/);
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head += 1;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < now.length - head &&
    old[old.length - 1 - tail] === now[now.length - 1 - tail]
  ) {
    tail += 1;
  }
  const from = old.slice(head, old.length - tail);
  const to = now.slice(head, now.length - tail);
  const table = Array.from({ length: from.length + 1 }, () => new Array(to.length + 1).fill(0));
  for (let i = from.length - 1; i >= 0; i -= 1) {
    for (let j = to.length - 1; j >= 0; j -= 1) {
      table[i][j] =
        from[i] === to[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const lines = old.slice(Math.max(0, head - 2), head).map((line) => `  ${line}`);
  let i = 0;
  let j = 0;
  while (i < from.length || j < to.length) {
    if (i < from.length && j < to.length && from[i] === to[j]) {
      lines.push(`  ${from[i]}`);
      i += 1;
      j += 1;
    } else if (j >= to.length || (i < from.length && table[i + 1][j] >= table[i][j + 1])) {
      lines.push(`- ${from[i]}`);
      i += 1;
    } else {
      lines.push(`+ ${to[j]}`);
      j += 1;
    }
  }
  return [...lines, ...now.slice(now.length - tail, now.length - tail + 2).map((l) => `  ${l}`)];
}
