import type { Element } from 'hast';

const SKIP_TAGS = new Set([
  'code',
  'pre',
  'svg',
  'math',
  'annotation',
  'script',
  'style',
  'artifact',
  'citation',
  'composite-citation',
  'highlighted-text',
  'mcp-ui-resource',
  'mcp-ui-carousel',
]);

export function isSkippedElement(node: Element): boolean {
  if (SKIP_TAGS.has(node.tagName)) {
    return true;
  }
  const className = node.properties?.className;
  if (Array.isArray(className)) {
    return className.some((name) => typeof name === 'string' && name.startsWith('katex'));
  }
  return typeof className === 'string' && className.startsWith('katex');
}
