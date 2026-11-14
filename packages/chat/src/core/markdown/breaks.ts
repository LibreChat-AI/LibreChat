import type { Root, Element, RootContent } from 'hast';
import type { Plugin } from 'unified';
import { isSkippedElement } from './prose';

const BREAK = /^<br[ \t]*\/?>$/i;

/** Markdown groups consecutive standalone HTML lines into one raw node. Leave mixed blocks alone. */
function countBreaks(value: string): number {
  if (BREAK.test(value)) {
    return 1;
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
    // Chat preserves soft newlines, so a break on a line of its own would render three times.
    const previous = result[result.length - 1];
    if (previous?.type === 'text' && previous.value.endsWith('\n')) {
      previous.value = previous.value.replace(/(^|[^\r\n \t])[ \t]*\r?\n$/, '$1');
    }
    for (let n = 0; n < count; n++) {
      result.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
    }
    const next = children[i + 1];
    if (next?.type === 'text') {
      next.value = next.value.replace(/^[ \t]*\r?\n/, '');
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
