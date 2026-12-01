import { ToolInputError } from '../format';

/**
 * Longest prompt the image tools accept, the limit of the gpt-image models. It exceeds
 * `MAX_TOOL_SCHEMA_STRING_LENGTH`, so the tool schemas leave it out and the handlers enforce it.
 */
export const MAX_IMAGE_PROMPT_CHARS = 32_000;

/** Characters as JSON Schema's `maxLength` counts them: code points, not UTF-16 code units. */
function countCharacters(text: string): number {
  if (text.length <= MAX_IMAGE_PROMPT_CHARS) {
    return text.length;
  }
  return Array.from(text).length;
}

/**
 * Validates an image tool's `prompt` argument and returns it.
 * @throws When the prompt is missing, or a `ToolInputError` the model reads when it is longer
 *   than {@link MAX_IMAGE_PROMPT_CHARS}.
 */
export function assertImagePrompt(prompt: string | undefined | null): string {
  if (!prompt) {
    throw new Error('Missing required field: prompt');
  }
  const length = countCharacters(prompt);
  if (length > MAX_IMAGE_PROMPT_CHARS) {
    throw new ToolInputError(
      `The prompt is ${length} characters long, but image prompts cannot exceed ${MAX_IMAGE_PROMPT_CHARS} characters. Shorten the prompt and try again.`,
    );
  }
  return prompt;
}
