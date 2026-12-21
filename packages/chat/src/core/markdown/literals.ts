import type { MdastNode } from '../parts/splitMarkdown';
import { parseToMdast } from '../parts/splitMarkdown';

/** What a reply shows as written, so no marker is read in it. */
const LITERAL_TYPES = new Set(['code', 'inlineCode', 'math', 'inlineMath', 'html']);

/** Where the code, math and HTML of a parsed reply start and end, in order. */
export function literalRanges(
  node: MdastNode,
  ranges: Array<[number, number]> = [],
): Array<[number, number]> {
  if (LITERAL_TYPES.has(node.type)) {
    ranges.push([node.position?.start?.offset ?? 0, node.position?.end?.offset ?? 0]);
    return ranges;
  }
  for (const child of node.children ?? []) {
    literalRanges(child, ranges);
  }
  return ranges;
}

/**
 * Markdown with `change` made to everything but its code, math and HTML. Text that `change` leaves
 * alone is not parsed.
 */
export function outsideLiterals(text: string, change: (text: string) => string): string {
  if (change(text) === text) {
    return text;
  }
  let changed = '';
  let position = 0;
  for (const [start, end] of literalRanges(parseToMdast(text))) {
    changed += change(text.slice(position, start)) + text.slice(start, end);
    position = end;
  }
  return changed + change(text.slice(position));
}

/**
 * Markdown without the end that `tail` finds in it, unless that end is in code, math or HTML. Text
 * without such an end is not parsed.
 */
export function withoutTail(text: string, tail: RegExp): string {
  const index = text.search(tail);
  if (index === -1) {
    return text;
  }
  const literal = literalRanges(parseToMdast(text)).some(
    ([start, end]) => index >= start && index < end,
  );
  return literal ? text : text.slice(0, index);
}
