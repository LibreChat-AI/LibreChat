import { replaceCodeBlocks } from '@librechat/data-schemas';

const SUMMARY = /"summary"\s*:\s*("(?:[^"\\]|\\.)*")/;
const TITLE = /"title"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** The first sentence that stands for the drawing. The block may be cut off or not quite JSON. */
function sentenceOf(block: string): string {
  const quoted = (SUMMARY.exec(block) ?? TITLE.exec(block))?.[1];
  if (!quoted) {
    return '';
  }
  try {
    return String(JSON.parse(quoted));
  } catch {
    return quoted.slice(1, -1);
  }
}

/**
 * The text a voice reads for an answer: one sentence in place of each drawing, the `visual` block
 * that `@librechat/chat` draws.
 */
export const toSpokenText = (text: string): string => replaceCodeBlocks(text, 'visual', sentenceOf);
