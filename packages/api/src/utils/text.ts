import { logger } from '@librechat/data-schemas';

/** Token count function that can be sync or async */
export type TokenCountFn = (text: string) => number | Promise<number>;

export function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Safety buffer multiplier applied to character position estimates during truncation.
 *
 * We use 98% (0.98) rather than 100% to intentionally undershoot the target on the first attempt.
 * This is necessary because:
 * - Token density varies across text (some regions may have more tokens per character than the average)
 * - The ratio-based estimate assumes uniform token distribution, which is rarely true
 * - Undershooting is safer than overshooting: exceeding the limit requires another iteration,
 *   while being slightly under is acceptable
 * - In practice, this buffer reduces refinement iterations from 2-3 down to 0-1 in most cases
 *
 * @example
 * // If text has 1000 chars and 250 tokens (4 chars/token average), targeting 100 tokens:
 * // Without buffer: estimate = 1000 * (100/250) = 400 chars → might yield 105 tokens (over!)
 * // With 0.98 buffer: estimate = 400 * 0.98 = 392 chars → likely yields 97-99 tokens (safe)
 */
const TRUNCATION_SAFETY_BUFFER = 0.98;

/** The share of the limit at which the search for the longest fitting text is close enough. */
const SUFFICIENT_FILL = 0.9;

/** How far back a cut looks for the end of a word. Text without spaces is cut where it is. */
const WORD_LOOKBACK = 100;

/** The start of a text, at most `length` long, without half a word or half a surrogate pair. */
export function sliceStart(text: string, length: number): string {
  const end = (text.codePointAt(length - 1) ?? 0) > 0xffff ? length - 1 : length;
  const head = text.slice(0, end);
  if (end >= text.length || /\s/.test(text[end])) {
    return head;
  }
  const from = Math.max(0, end - WORD_LOOKBACK);
  const wordEnd = head.slice(from).search(/(?<=\S)\s+\S*$/);
  return wordEnd < 0 ? head : head.slice(0, from + wordEnd);
}

/**
 * Processes text content by counting tokens and truncating if it exceeds the specified limit.
 * Uses ratio-based estimation to minimize expensive tokenCountFn calls.
 *
 * @param text - The text content to process
 * @param tokenLimit - The maximum number of tokens allowed
 * @param tokenCountFn - Function to count tokens (can be sync or async)
 * @param preserve - Which part of a text that is too long is kept
 * @param reserve - Tokens of the limit that a cut leaves free, for what the caller adds to it
 * @returns Promise resolving to object with processed text, token count, and truncation status
 *
 * @remarks
 * This function uses a ratio-based estimation algorithm instead of binary search.
 * Binary search would require O(log n) tokenCountFn calls (~17 for 100k chars),
 * while this approach typically requires only 2-3 calls for a 90%+ reduction in CPU usage.
 * Only text of very uneven density, which defeats the estimate, is searched by halving at the end,
 * so the result never exceeds the limit.
 */
export async function processTextWithTokenLimit({
  text,
  tokenLimit: fullLimit,
  tokenCountFn,
  preserve = 'start',
  reserve = 0,
}: {
  text: string;
  tokenLimit: number;
  tokenCountFn: TokenCountFn;
  preserve?: 'start' | 'end';
  reserve?: number;
}): Promise<{ text: string; tokenCount: number; wasTruncated: boolean }> {
  const originalTokenCount = await tokenCountFn(text);

  if (originalTokenCount <= fullLimit) {
    return {
      text,
      tokenCount: originalTokenCount,
      wasTruncated: false,
    };
  }

  const tokenLimit = Math.max(0, fullLimit - reserve);

  logger.debug(
    `[textTokenLimiter] Text content exceeds token limit: ${originalTokenCount} > ${tokenLimit}, truncating...`,
  );

  const ratio = tokenLimit / originalTokenCount;
  let charPosition = Math.floor(text.length * ratio * TRUNCATION_SAFETY_BUFFER);

  const sliceText = (position: number) => {
    if (position <= 0) {
      return '';
    }
    return preserve === 'end' ? text.slice(-position) : sliceStart(text, position);
  };

  let truncatedText = sliceText(charPosition);
  let tokenCount = await tokenCountFn(truncatedText);

  const maxIterations = 5;
  let iterations = 0;

  while (tokenCount > tokenLimit && iterations < maxIterations && charPosition > 0) {
    const overageRatio = tokenLimit / tokenCount;
    charPosition = Math.floor(charPosition * overageRatio * TRUNCATION_SAFETY_BUFFER);
    truncatedText = sliceText(charPosition);
    tokenCount = await tokenCountFn(truncatedText);
    iterations++;
  }

  if (tokenCount > tokenLimit) {
    /* `fits` only moves to a length that was counted and `over` only shrinks, so this ends within
       the limit whatever the counter returns. */
    let fits = 0;
    let over = charPosition;
    truncatedText = '';
    tokenCount = 0;
    while (over - fits > 1 && tokenCount < tokenLimit * SUFFICIENT_FILL) {
      const middle = Math.floor((fits + over) / 2);
      const candidate = sliceText(middle);
      const count = await tokenCountFn(candidate);
      if (count <= tokenLimit) {
        fits = middle;
        truncatedText = candidate;
        tokenCount = count;
      } else {
        over = middle;
      }
    }
  }

  logger.warn(
    `[textTokenLimiter] Text truncated from ${originalTokenCount} to ${tokenCount} tokens (limit: ${tokenLimit})`,
  );

  return {
    text: truncatedText,
    tokenCount,
    wasTruncated: true,
  };
}

/**
 * Truncates to `maxChars` keeping head and tail around an explicit marker, so
 * the consumer (usually a model) can tell the content was cut and by how much.
 */
export function truncateMiddle(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }

  const indicator = `\n\n... [truncated: ${value.length} chars exceeded ${maxChars} limit] ...\n\n`;
  const available = maxChars - indicator.length;
  if (available <= 0) {
    return value.slice(0, maxChars);
  }

  const headSize = Math.ceil(available * 0.7);
  const tailSize = available - headSize;
  return value.slice(0, headSize) + indicator + value.slice(value.length - tailSize);
}
