import { MAX_IMAGE_PROMPT_CHARS, assertImagePrompt } from './prompt';
import { ToolInputError, formatToolError } from '../format';

describe('assertImagePrompt', () => {
  it('returns a prompt up to the limit', () => {
    const prompt = 'a'.repeat(MAX_IMAGE_PROMPT_CHARS);
    expect(assertImagePrompt(prompt)).toBe(prompt);
  });

  it('counts code points, as JSON Schema maxLength does', () => {
    const prompt = '\u{1F600}'.repeat(MAX_IMAGE_PROMPT_CHARS);
    expect(prompt.length).toBe(MAX_IMAGE_PROMPT_CHARS * 2);
    expect(assertImagePrompt(prompt)).toBe(prompt);
  });

  it('rejects a longer prompt with model-facing guidance', () => {
    const length = MAX_IMAGE_PROMPT_CHARS + 1;
    let thrown: unknown;
    try {
      assertImagePrompt('a'.repeat(length));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolInputError);
    expect(formatToolError(thrown)).toBe(
      `Error: The prompt is ${length} characters long, but image prompts cannot exceed ${MAX_IMAGE_PROMPT_CHARS} characters. Shorten the prompt and try again.`,
    );
  });

  it('keeps the missing-prompt error', () => {
    expect(() => assertImagePrompt('')).toThrow('Missing required field: prompt');
    expect(() => assertImagePrompt(undefined)).toThrow('Missing required field: prompt');
  });
});
