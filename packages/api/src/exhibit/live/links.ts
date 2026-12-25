import { isUtf8 } from 'node:buffer';
import type { ArtifactFileInput } from '@librechat/data-schemas';

/** They travel with the page around the artifact, so there is an end to them. */
const MAX_LINKS = 500;
const MAX_BYTES = 32 * 1024;
const MAX_LENGTH = 2_000;

const ADDRESS = /\b(?:https?:\/\/|mailto:)[^\s"'`<>\\]+/gi;
const AMPERSAND = /&(?:amp|#38|#x26);/gi;
/** What a sentence or a call puts right after an address. */
const TRAILING = /[).,;:!?\]}]+$/;

/** An address the way a browser writes it, or nothing. */
const normalize = (text: string): string | undefined =>
  URL.canParse(text) ? new URL(text).href : undefined;

/**
 * The addresses that stand in the files of a version, in full. A live page opens only these: one
 * that a script puts together could carry what the page has read. An address with something to be
 * filled in is found as it is written, and so matches nothing that a page makes of it.
 */
export function findLinks(files: readonly ArtifactFileInput[]): string[] {
  const found = new Set<string>();
  let bytes = 0;
  const inOrder = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const { content } of inOrder) {
    /** Files that were stored before come as bytes, whatever is in them. */
    if (typeof content !== 'string' && !isUtf8(content)) {
      continue;
    }
    for (const [match] of content.toString().matchAll(ADDRESS)) {
      if (match.length > MAX_LENGTH) {
        continue;
      }
      const written = match.replace(AMPERSAND, '&');
      for (const text of new Set([written, written.replace(TRAILING, '')])) {
        const link = normalize(text);
        if (link === undefined || found.has(link)) {
          continue;
        }
        bytes += Buffer.byteLength(link);
        if (found.size === MAX_LINKS || bytes > MAX_BYTES) {
          return [...found];
        }
        found.add(link);
      }
    }
  }
  return [...found];
}
