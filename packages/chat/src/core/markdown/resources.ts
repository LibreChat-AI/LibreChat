import type { TAttachment, TMessage, UIResource } from 'librechat-data-provider';
import type { Node } from 'unist';
import type { MdastNode } from '../parts/splitMarkdown';
import { parseToMdast } from '../parts/splitMarkdown';
import { resourcesOf } from '../apps';

/*
 * Where a reply places a UI resource: `\ui{id}` for one and `\ui{id1,id2}` for several side by
 * side. The ids are those of the `ui://` resources its tool calls returned as attachments. One
 * grammar for every surface that draws, indexes or copies them.
 */

export const UI_RESOURCE_MARKER = '\\ui';
/** A whole marker, with everything between the braces captured. */
const UI_RESOURCE_PATTERN = /\\ui\{([\w]+(?:,[\w]+)*)\}/g;

/** A marker as its source is written, which may escape the backslash, and the space before it. */
const MARKER_SOURCE = /[ \t]*\\{1,2}ui\{\w+(?:,\w+)*\}/g;
/** The start of a marker the text ends in before its closing brace has arrived. */
const UNFINISHED_MARKER = /\\u(?:i(?:\{[\w,]*)?)?$/;

/** A text node, or the node the plugin puts in a marker's place. */
export interface UIResourceNode {
  type: string;
  value?: string;
  data?: {
    hName: string;
    hProperties: {
      resourceId?: string;
      resourceIds?: string[];
    };
  };
  children?: UIResourceNode[];
}

/** What the plugin reads of a tree: any mdast or unist node fits. */
type TreeNode = { type: string; value?: string; children?: TreeNode[] };

function markerNode(ids: string[]): UIResourceNode {
  if (ids.length === 1) {
    const hName = 'mcp-ui-resource';
    return { type: hName, data: { hName, hProperties: { resourceId: ids[0] } } };
  }
  const hName = 'mcp-ui-carousel';
  return { type: hName, data: { hName, hProperties: { resourceIds: ids } } };
}

/** The nodes a text node becomes, or `null` when it names no resource. */
function splitMarkers(value: string): UIResourceNode[] | null {
  const nodes: UIResourceNode[] = [];
  let position = 0;
  for (const match of value.matchAll(UI_RESOURCE_PATTERN)) {
    if (match.index > position) {
      nodes.push({ type: 'text', value: value.slice(position, match.index) });
    }
    nodes.push(markerNode(match[1].split(',')));
    position = match.index + match[0].length;
  }
  if (nodes.length === 0) {
    return null;
  }
  if (position < value.length) {
    nodes.push({ type: 'text', value: value.slice(position) });
  }
  return nodes;
}

function replaceMarkers(node: TreeNode): void {
  const { children } = node;
  if (children == null) {
    return;
  }
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const nodes =
      child.type === 'text' && typeof child.value === 'string' ? splitMarkers(child.value) : null;
    if (nodes == null) {
      replaceMarkers(child);
      continue;
    }
    children.splice(index, 1, ...nodes);
    index += nodes.length - 1;
  }
}

/**
 * remark plugin that turns each marker in a reply's text into an `mcp-ui-resource` element, or an
 * `mcp-ui-carousel` for several ids. It reads text nodes only, so a marker in code stays text.
 */
export function remarkResources(): (tree: Node) => void {
  return replaceMarkers;
}

/**
 * Text without the start of a marker that is still arriving, so a reader never sees a marker
 * being written out before the resource takes its place.
 */
export function withoutUnfinishedMarker(text: string): string {
  return text.replace(UNFINISHED_MARKER, '');
}

/** What the plugin leaves as it is, because the reply shows it as written. */
const LITERAL_TYPES = new Set(['code', 'inlineCode', 'math', 'inlineMath', 'html']);

function literalRanges(node: MdastNode, ranges: Array<[number, number]> = []) {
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
 * A reply's markdown without its resource markers, as it is copied from a surface that draws the
 * resources. A line that held nothing else goes with them, and the text around it keeps the
 * larger of the two gaps. Markers in code stay, as the reply shows them.
 */
export function withoutResourceMarkers(text: string): string {
  if (text.search(UI_RESOURCE_PATTERN) === -1) {
    return text;
  }
  const literals = literalRanges(parseToMdast(text));
  let kept = '';
  let position = 0;
  for (const match of text.matchAll(MARKER_SOURCE)) {
    const { index } = match;
    if (literals.some(([start, end]) => index >= start && index < end)) {
      continue;
    }
    kept += text.slice(position, index);
    position = Math.max(position, index + match[0].length);
    if (kept !== '' && !kept.endsWith('\n')) {
      continue;
    }
    const [gap, breaks] = /^[ \t]*(\n*)/.exec(text.slice(position)) ?? ['', ''];
    const before = kept.length - kept.replace(/\n+$/, '').length;
    if (kept !== '') {
      kept += breaks.slice(before);
    }
    position += gap.length;
  }
  return position >= text.length ? kept.trimEnd() : kept + text.slice(position);
}

/** Adds the resources a list of attachments carries to an index by id; a later one wins. */
export function addResources(
  index: Map<string, UIResource>,
  attachments: ReadonlyArray<TAttachment> | null | undefined,
): void {
  for (const attachment of attachments ?? []) {
    for (const resource of resourcesOf(attachment)) {
      if (resource?.resourceId) {
        index.set(resource.resourceId, resource);
      }
    }
  }
}

/** Shared so a conversation with no resources keeps one stable index. */
export const NO_RESOURCES: ReadonlyMap<string, UIResource> = new Map<string, UIResource>();

/**
 * Every resource in a conversation, by id, so a reply can place one an earlier turn produced. An
 * id is derived from the resource itself: two branches that share one share the resource.
 */
export function indexResources(
  messages: ReadonlyArray<TMessage> | null | undefined,
): ReadonlyMap<string, UIResource> {
  const index = new Map<string, UIResource>();
  for (const message of messages ?? []) {
    addResources(index, message?.attachments);
  }
  return index.size === 0 ? NO_RESOURCES : index;
}
