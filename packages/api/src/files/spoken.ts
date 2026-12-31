import { replaceCodeBlocks } from '@librechat/data-schemas';

const SUMMARY = /"summary"\s*:\s*("(?:[^"\\]|\\.)*")/;
const TITLE = /"title"\s*:\s*("(?:[^"\\]|\\.)*")/;

function textOf(field: RegExp, block: string): string {
  const quoted = field.exec(block)?.[1] ?? '""';
  try {
    return String(JSON.parse(quoted)).trim();
  } catch {
    return quoted.slice(1, -1).trim();
  }
}

/** The first sentence that stands for the drawing. The block may be cut off or not quite JSON. */
const sentenceOf = (block: string): string => textOf(SUMMARY, block) || textOf(TITLE, block);

/**
 * The text a voice reads for an answer: one sentence in place of each drawing, the `visual` block
 * that `@librechat/chat` draws.
 */
export const toSpokenText = (text: string): string => replaceCodeBlocks(text, 'visual', sentenceOf);
