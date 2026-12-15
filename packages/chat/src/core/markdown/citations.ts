import type { Node } from 'unist';
import { withoutTail } from './literals';

/**
 * Citation Regex Patterns
 *
 * These patterns handle two formats that LLMs may output:
 * 1. Literal escape sequences: "\ue202turn0search0" (backslash + "ue202" = 6 chars)
 * 2. Actual Unicode characters: "turn0search0" (U+E202 = 1 char, private use area)
 *
 * The system instructs LLMs to output literal escape sequences, but some models
 * may convert them to actual Unicode characters during text generation. These
 * dual-format patterns ensure robust citation handling regardless of output format.
 *
 * Citation Format:
 * - \ue202 / U+E202: Standalone citation marker (before each anchor)
 * - \ue200 / U+E200: Composite group start
 * - \ue201 / U+E201: Composite group end
 * - \ue203 / U+E203: Highlight span start
 * - \ue204 / U+E204: Highlight span end
 *
 * Anchor Pattern: turn{N}{type}{index}
 * - N: Turn number (0-based)
 * - type: search|image|news|video|ref|file
 * - index: Result index within that type (0-based)
 *
 * Examples:
 * - Standalone: "Statement.\ue202turn0search0"
 * - Composite: "\ue200\ue202turn0search0\ue202turn0news1\ue201"
 * - Highlighted: "\ue203Cited text.\ue204\ue202turn0search0"
 */

/** Matches highlighted text spans in both literal and Unicode formats */
export const SPAN_REGEX: RegExp = /((?:\\ue203|\ue203).*?(?:\\ue204|\ue204))/g;

/** Matches composite citation blocks (multiple citations grouped together) */
export const COMPOSITE_REGEX: RegExp = /((?:\\ue200|\ue200).*?(?:\\ue201|\ue201))/g;

/** Matches standalone citation anchors with turn, type, and index capture groups */
export const STANDALONE_PATTERN: RegExp =
  /(?:\\ue202|\ue202)turn(\d+)(search|image|news|video|ref|file)(\d+)/g;

/** Removes all citation marker characters from text for clean display */
export const CLEANUP_REGEX: RegExp =
  /\\ue200|\\ue201|\\ue202|\\ue203|\\ue204|\\ue206|\ue200|\ue201|\ue202|\ue203|\ue204|\ue206/g;

/** Matches invalid/orphaned citations (with leading whitespace) for removal */
export const INVALID_CITATION_REGEX: RegExp =
  /\s*(?:\\ue202|\ue202)turn\d+(search|news|image|video|ref|file)\d+/g;

/** The start of a marker, or of an anchor behind one, that the text ends in. */
const UNFINISHED_CITATION =
  /(?:\\(?:u(?:e(?:20?)?)?)?|(?:\\ue202|\ue202)(?:t(?:u(?:r(?:n(?:\d+[a-z]*)?)?)?)?)?)$/;

/**
 * Text as it reads where nothing draws its citations: without their anchors, each with the space
 * before it, and without the characters that open and close groups and highlights.
 */
export function withoutCitations(text: string): string {
  if (text.search(CLEANUP_REGEX) === -1) {
    return text;
  }
  return text
    .replace(COMPOSITE_REGEX, (group) => {
      const anchors = group.match(STANDALONE_PATTERN);
      return anchors ? anchors.join('') : group;
    })
    .replace(INVALID_CITATION_REGEX, '')
    .replace(CLEANUP_REGEX, '');
}

/**
 * Text without the start of a citation that is still arriving, so a reader never sees a marker
 * being written out before the whole of it is taken away.
 */
export function withoutUnfinishedCitation(text: string): string {
  return withoutTail(text, UNFINISHED_CITATION);
}

/** What the plugin reads of a tree: any mdast or unist node fits. */
type TreeNode = { type: string; value?: string; url?: string; children?: TreeNode[] };

function dropCitations(node: TreeNode): void {
  if (node.type === 'text' && node.value != null) {
    node.value = withoutCitations(node.value);
  } else if (node.type === 'link' && node.url != null) {
    /* A bare address takes in the anchor written against it. */
    node.url = withoutCitations(node.url);
  }
  node.children?.forEach(dropCitations);
}

/**
 * remark plugin for a reply whose citations nothing draws: takes their markers out of its text. It
 * reads text nodes and link addresses only, so a marker in code stays as written.
 */
export function remarkWithoutCitations(): (tree: Node) => void {
  return dropCitations;
}
