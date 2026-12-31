import { VISUAL_LANGUAGE, readVisual } from 'librechat-data-provider';
import { replaceCodeBlocks } from '~/utils/markdown';

/** The first sentence that stands for the drawing. The block may be cut off or not quite JSON. */
function sentenceOf(block: string): string {
  const { summary, title } = readVisual(block);
  return summary ?? title ?? '';
}

/**
 * The text a voice reads for an answer: one sentence in place of each drawing, the `visual` block
 * that `@librechat/chat` draws.
 */
export const toSpokenText = (text: string): string =>
  replaceCodeBlocks(text, VISUAL_LANGUAGE, sentenceOf);
