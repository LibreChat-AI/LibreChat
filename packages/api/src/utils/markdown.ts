import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-llm-math';
import { fromMarkdown } from 'mdast-util-from-markdown';

interface MarkdownNode {
  type: string;
  lang?: string | null;
  value?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
}

/**
 * Puts text in place of each fenced code block of one language, wherever Markdown has one: in a
 * list, in a quote, or cut off. A block that is shown as an example inside another one stays.
 */
export function replaceCodeBlocks(
  text: string,
  language: string,
  replace: (code: string) => string,
): string {
  if (!text.includes(language)) {
    return text;
  }
  const parts: string[] = [];
  let cursor = 0;
  const visit = ({ type, lang, value = '', position, children = [] }: MarkdownNode): void => {
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (type === 'code' && lang === language && start !== undefined && end !== undefined) {
      parts.push(text.slice(cursor, start), replace(value));
      cursor = end;
      return;
    }
    children.forEach(visit);
  };
  visit(
    fromMarkdown(text, {
      extensions: [gfm(), math({ singleDollarTextMath: false })],
      mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
    }),
  );
  return parts.join('') + text.slice(cursor);
}
