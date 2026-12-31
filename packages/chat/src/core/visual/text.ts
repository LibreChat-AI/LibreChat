import {
  VISUAL_LANGUAGE,
  describeVisual,
  readVisual,
  visualToMarkdown,
} from 'librechat-data-provider';
import type { VisualText, VisualWords } from 'librechat-data-provider';
import type { MdastNode } from '../parts/splitMarkdown';
import { parseToMdast } from '../parts/splitMarkdown';

const HAS_VISUAL = new RegExp(`(?:\`{3}|~{3})[ \\t]*${VISUAL_LANGUAGE}(?:\\s|$)`);

function blocksOf(node: MdastNode, found: MdastNode[] = []): MdastNode[] {
  if (node.type === 'code' && node.lang === VISUAL_LANGUAGE) {
    found.push(node);
  }
  node.children?.forEach((child) => blocksOf(child, found));
  return found;
}

function replaceVisuals(
  markdown: string,
  replace: (text: VisualText) => string,
  words?: VisualWords,
): string {
  if (!HAS_VISUAL.test(markdown)) {
    return markdown;
  }
  let result = '';
  let from = 0;
  for (const { value = '', position } of blocksOf(parseToMdast(markdown))) {
    const start = position?.start?.offset;
    const end = position?.end?.offset;
    const text = describeVisual(readVisual(value), words);
    if (start === undefined || end === undefined || !text) {
      continue;
    }
    /** What stands before the block on its line, such as the indentation of a list, goes on. */
    const lineStart = markdown.lastIndexOf('\n', start - 1) + 1;
    const indent = markdown.slice(lineStart, start).replace(/[^\s>]/g, ' ');
    result += markdown.slice(from, start) + replace(text).replace(/\n/g, `\n${indent}`);
    from = end;
  }
  return result + markdown.slice(from);
}

/** The same markdown with each visual in words, for a place that cannot draw one. The words beside
 *  the model's own are English unless `words` has them, as from `visualWords`. */
export const visualsToText = (markdown: string, words?: VisualWords): string =>
  replaceVisuals(markdown, visualToMarkdown, words);

/** The same markdown with each visual as its one sentence, for a voice. */
export const visualsToSpeech = (markdown: string): string =>
  replaceVisuals(markdown, ({ title, summary }) => summary ?? title ?? '');
