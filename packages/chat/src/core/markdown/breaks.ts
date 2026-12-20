import type { Root, Element, RootContent } from 'hast';
import type { Plugin } from 'unified';
import { isSkippedElement } from './prose';

const BREAK = /^<br[ \t]*\/?>$/i;

/** Markdown groups consecutive standalone HTML lines into one raw node. Leave mixed blocks alone. */
export function countBreaks(value: string): number {
  if (!value.includes('\n')) {
    return BREAK.test(value.trim()) ? 1 : 0;
  }
  let count = 0;
  for (const line of value.split(/\r?\n/)) {
    const tag = line.trim();
    if (!tag) {
      continue;
    }
    if (!BREAK.test(tag)) {
      return 0;
    }
    count++;
  }
  return count;
}

type Neighbor = { type: string; value?: string };

/** Normalize adjacent soft lines before rendering or copying a bare break in pre-wrapped prose. */
export function trimBreakWhitespace(previous?: Neighbor, next?: Neighbor): void {
  if (previous?.type === 'text' && previous.value?.endsWith('\n')) {
    previous.value = previous.value.replace(/(^|[^\r\n \t])[ \t]*\r?\n$/, '$1');
  }
  if (next?.type === 'text' && next.value) {
    next.value = next.value.replace(/^[ \t]*(?:\r?\n)?/, '');
  }
}

function convert(parent: Root | Element): void {
  const { children } = parent;
  let result: RootContent[] | undefined;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'element' && !isSkippedElement(child)) {
      convert(child);
    }
    const count = child.type === 'raw' ? countBreaks(child.value) : 0;
    if (!count) {
      result?.push(child);
      continue;
    }

    result ??= children.slice(0, i);
    trimBreakWhitespace(children[i - 1], children[i + 1]);
    for (let n = 0; n < count; n++) {
      result.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
    }
  }
  if (result) {
    parent.children = result;
  }
}

/** Only raw, attribute-free breaks become elements. React Markdown escapes all other HTML. */
export const rehypeSafeBreaks: Plugin<[], Root> = () => (tree, file) => {
  if (typeof file.value === 'string' && /<br/i.test(file.value)) {
    convert(tree);
  }
};
