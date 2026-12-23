import { createHash } from 'node:crypto';
import { ErrorTypes } from 'librechat-data-provider';
import type { Artifact, Part } from '@a2a-js/sdk';
import { A2ARunError } from './errors';
import { readParts } from './parts';

interface Segment {
  length: number;
  hash: string;
}

/** What earlier legs of the same task already showed of one artifact, one segment for each. */
export interface A2ASeenArtifact {
  id: string;
  segments: Segment[];
  /** The hashes of the files that were returned with it. */
  files: string[];
  closed: boolean;
}

export interface A2AReturnedFile {
  name: string;
  type: string;
  source: Buffer | URL;
}

interface Entry {
  name: string;
  content: string;
  /** The part of `content` the user has. */
  shown: string;
  closed: boolean;
  /** What earlier legs showed. `content` and `shown` begin after it until the whole text comes. */
  earlier: Segment[];
  files: Set<string>;
}

const MAX_NAME_CHARS = 200;

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

const createEntry = ({ segments, files, closed }: Omit<A2ASeenArtifact, 'id'>): Entry => ({
  name: '',
  content: '',
  shown: '',
  closed,
  earlier: segments,
  files: new Set(files),
});

const extend = (earlier: Segment[], shown: string): Segment[] =>
  shown ? [...earlier, { length: shown.length, hash: digest(shown) }] : earlier;

/** The start of `content` that earlier legs showed, or nothing when it says something else now. */
function matchEarlier(content: string, segments: Segment[]): string | undefined {
  let end = 0;
  for (const { length, hash } of segments) {
    if (digest(content.slice(end, end + length)) !== hash) return undefined;
    end += length;
  }
  return content.slice(0, end);
}

function cleanName(name: string): string {
  return name
    .replace(/[\p{Cc}[\]]+/gu, ' ')
    .trim()
    .slice(0, MAX_NAME_CHARS);
}

function parseWebUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined;
}

export function renderLink(name: string, url: URL): string {
  const href = url.href.replace(/[()]/g, (paren) => (paren === '(' ? '%28' : '%29'));
  return `\n[${cleanName(name) || 'File'}](${href}) (${url.host})\n`;
}

/** The text of a part that is no step or thought, with data as JSON. A file has none. */
export function renderPart({ content, filename }: Part, fetchUrls = false): string {
  if (content?.$case === 'text') return content.value;
  if (content?.$case === 'data') {
    return `\n\`\`\`json\n${JSON.stringify(content.value ?? null, null, 2)}\n\`\`\`\n`;
  }
  if (content?.$case !== 'url') return '';
  const url = parseWebUrl(content.value);
  if (!url) return '';
  return fetchUrls ? '' : renderLink(filename, url);
}

/** What earlier legs of the same task already showed of the thoughts in one artifact. */
export type A2ASeenThoughts = Pick<A2ASeenArtifact, 'id' | 'segments'>;

/** The thoughts in the artifacts of a task, of which only what is new is shown. */
export class ArtifactThoughts {
  private readonly entries = new Map<string, Pick<Entry, 'shown' | 'earlier'>>();

  constructor(seen: readonly A2ASeenThoughts[] = []) {
    for (const { id, segments } of seen) this.entries.set(id, { shown: '', earlier: segments });
  }

  /** Records the thoughts of an artifact and returns the part that was not shown before. */
  take(id: string, text: string, append: boolean): string {
    const { shown, earlier } = this.entries.get(id) ?? { shown: '', earlier: [] };
    if (append) {
      this.entries.set(id, { shown: shown + text, earlier });
      return text;
    }
    this.entries.set(id, { shown: text, earlier: [] });
    const start = matchEarlier(text, earlier);
    if (start == null || !text.startsWith(start + shown)) return `\n${text}`;
    return text.slice(start.length + shown.length);
  }

  /** What to carry over a pause, so that the next leg does not repeat it. */
  snapshot(): A2ASeenThoughts[] {
    return [...this.entries].map(([id, { shown, earlier }]) => ({
      id,
      segments: extend(earlier, shown),
    }));
  }
}

/**
 * Turns the artifacts of a task, which may be repeated or replaced, into text that only grows,
 * since what was streamed cannot be taken back. Where a final artifact contradicts the streamed
 * text, the final one is added below it.
 */
export class ArtifactText {
  /** Whether a final artifact contradicted what the user had already been shown. */
  revised = false;
  /** Whether this leg has shown anything. */
  shown = false;
  private bytes = 0;
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly limits: { maxArtifactBytes: number; maxFileBytes: number },
    private readonly fetchUrls: boolean,
    seen: readonly A2ASeenArtifact[] = [],
  ) {
    for (const { id, ...earlier } of seen) this.entries.set(id, createEntry(earlier));
  }

  /** Records an artifact and returns the files in it that were not returned before. */
  apply(artifact: Artifact, appended: boolean, closed: boolean): A2AReturnedFile[] {
    const { artifactId: id, name, parts } = artifact;
    const entry = this.entries.get(id) ?? createEntry({ segments: [], files: [], closed: false });
    this.entries.set(id, entry);
    const { text, steps } = readParts(parts, (part) => renderPart(part, this.fetchUrls));
    /** A step that is reported on an artifact is no new version of its text. */
    const append = appended || (steps.length > 0 && !text);
    this.bytes += Buffer.byteLength(text) - (append ? 0 : Buffer.byteLength(entry.content));
    if (this.bytes > this.limits.maxArtifactBytes) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);

    entry.name = name || entry.name;
    entry.content = append ? entry.content + text : text;
    entry.closed ||= closed;
    if (entry.earlier.length > 0 && !append) {
      const start = matchEarlier(entry.content, entry.earlier);
      entry.earlier = [];
      /** Text that differs from what was shown stays unmatched, and counts as revised. */
      entry.shown = start == null ? `${entry.content}\0` : start + entry.shown;
    }
    return this.collectFiles(entry, parts);
  }

  private collectFiles({ files }: Entry, parts: readonly Part[]): A2AReturnedFile[] {
    const found: A2AReturnedFile[] = [];
    const add = (file: A2AReturnedFile, content: Buffer | string) => {
      const hash = digest(content);
      if (!files.has(hash)) found.push(file);
      files.add(hash);
    };
    for (const { content, filename, mediaType } of parts) {
      const file = { name: cleanName(filename), type: mediaType || 'application/octet-stream' };
      if (content?.$case === 'raw') {
        if (content.value.byteLength > this.limits.maxFileBytes) {
          throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
        }
        add({ ...file, source: content.value }, content.value);
      }
      const url = content?.$case === 'url' && this.fetchUrls && parseWebUrl(content.value);
      if (url) add({ ...file, source: url }, url.href);
    }
    return found;
  }

  /**
   * The text to add now. One artifact is shown at a time, so a later one waits for an open one.
   * Nothing waits at a stop, which is the end or a question, since that may be about any of it.
   */
  take(stop = false): string {
    let added = '';
    let first = true;
    for (const entry of this.entries.values()) {
      const settled = stop || entry.closed;
      const { content, shown, earlier } = entry;
      if (content !== shown) {
        const heading =
          !first && shown === '' && earlier.length === 0 ? this.separate(entry.name) : '';
        if (content.startsWith(shown)) {
          added += heading + content.slice(shown.length);
          entry.shown = content;
        } else if (settled) {
          this.revised = true;
          added += `\n\n---\n\n${content}`;
          entry.shown = content;
        }
      }
      first = false;
      if (!settled) break;
    }
    this.shown ||= added !== '';
    return added;
  }

  private separate(name: string): string {
    const title = cleanName(name);
    return title ? `\n\n**${title}**\n\n` : '\n\n';
  }

  /** What to carry over a pause, so that the next leg does not repeat it. */
  snapshot(): A2ASeenArtifact[] {
    return [...this.entries].map(([id, { earlier, shown, files, closed }]) => ({
      id,
      closed,
      files: [...files],
      segments: extend(earlier, shown),
    }));
  }
}
