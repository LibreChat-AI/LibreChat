import { logger } from '@librechat/data-schemas';
import { Tokenizer as AiTokenizer } from 'ai-tokenizer';

export type EncodingName = 'o200k_base' | 'claude';

type EncodingData = ConstructorParameters<typeof AiTokenizer>[0];

const MAX_TOKENIZER_INPUT_LENGTH = 4 * 1024;
/** Bound BPE's quadratic merge work on uninterrupted text, including whitespace. */
const MAX_TOKENIZER_RUN_LENGTH = 256;
const WHITESPACE = /\s/u;
const LATIN1_WHITESPACE = Uint8Array.from({ length: 256 }, (_, code) =>
  Number(WHITESPACE.test(String.fromCharCode(code))),
);

/** ECMAScript whitespace and line terminators above Latin-1. */
function isWhitespace(code: number): boolean {
  return code < 256
    ? LATIN1_WHITESPACE[code] === 1
    : code === 0x1680 ||
        (code >= 0x2000 && code <= 0x200a) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f ||
        code === 0x3000 ||
        code === 0xfeff;
}

const LETTER = /[\p{L}\p{M}]/u;
const NUMBER = /\p{N}/u;
/** Unbroken runs up to this many UTF-8 bytes cost no more than their length to merge. */
const LINEAR_RUN_LENGTH = 32;

const RUN_SPACE = 1;
const RUN_LETTER = 2;
const RUN_NUMBER = 3;
const RUN_OTHER = 4;

function classifyRunCharacter(character: string): number {
  if (WHITESPACE.test(character)) {
    return RUN_SPACE;
  }
  if (LETTER.test(character)) {
    return RUN_LETTER;
  }
  return NUMBER.test(character) ? RUN_NUMBER : RUN_OTHER;
}

const ASCII_RUN_CLASSES = Uint8Array.from({ length: 128 }, (_, code) =>
  classifyRunCharacter(String.fromCharCode(code)),
);

function runWork(length: number): number {
  return length <= LINEAR_RUN_LENGTH ? length : Math.ceil((length * length) / LINEAR_RUN_LENGTH);
}

/**
 * Bytes' worth of merge work an exact count of `text` costs. The encoder merges
 * the UTF-8 bytes of one pre-tokenized piece at a time (a word, a whitespace run,
 * a punctuation run), and that work grows with the square of the piece's byte
 * length: 200 KB of unbroken whitespace takes ~25 s, while 1 MB of ordinary text
 * takes ~30 ms, and 16,000 unbroken CJK characters cost about seven times as much
 * as 16,000 ASCII letters. Ordinary text therefore costs its UTF-8 length here (its
 * length, for ASCII), and each long run of whitespace, letters or punctuation
 * costs the square of its byte length, so the budget keeps meaning time. Digits
 * depend on the encoding: o200k splits them into groups of three, so they never
 * form a long piece, while the Claude encoding keeps a whole digit run as one
 * piece (` ?\p{N}+`), so there it is charged like any other run. Letter runs that
 * change case may split into several pieces, so the figure can overstate the work
 * but does not understate it. The figure is never below `text.length`.
 *
 * With `limit`, the scan stops as soon as the work exceeds it and returns the
 * figure reached so far (still above `limit`), so rejecting huge input costs no
 * more than the budget it is checked against.
 */
export function getExactCountWork(
  text: string,
  {
    limit = Number.POSITIVE_INFINITY,
    encoding = 'o200k_base',
  }: { limit?: number; encoding?: EncodingName } = {},
): number {
  const digitsSplit = encoding === 'o200k_base';
  let work = 0;
  let run = 0;
  let previous = 0;
  for (let index = 0; index < text.length; index++) {
    if (work + runWork(run) > limit) {
      return work + runWork(run);
    }
    const code = text.charCodeAt(index);
    let runClass: number;
    let width = 1;
    if (code < 128) {
      runClass = ASCII_RUN_CLASSES[code];
    } else {
      const point = text.codePointAt(index) ?? code;
      if (point > 0xffff) {
        index++;
        width = 4;
      } else {
        width = point < 0x800 ? 2 : 3;
      }
      runClass = classifyRunCharacter(String.fromCodePoint(point));
    }
    if (runClass === previous && (runClass !== RUN_NUMBER || !digitsSplit)) {
      run += width;
      continue;
    }
    work += runWork(run);
    run = width;
    previous = runClass;
  }
  return work + runWork(run);
}

/** Near-exact budgeting count; seams can change BPE merges, but no content is omitted. */
function countBoundedTokens(text: string, tokenizer: AiTokenizer): number {
  let tokens = 0;
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + MAX_TOKENIZER_INPUT_LENGTH, text.length);
    let runLength = 0;
    let previousWhitespace = false;
    for (let index = offset; index < end; index++) {
      const whitespace = isWhitespace(text.charCodeAt(index));
      runLength = whitespace === previousWhitespace ? runLength + 1 : 1;
      previousWhitespace = whitespace;
      if (runLength >= MAX_TOKENIZER_RUN_LENGTH) {
        end = index + 1;
        break;
      }
    }
    const last = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end--;
    }
    tokens += tokenizer.encode(text.slice(offset, end), [], []).length;
    offset = end;
  }
  return tokens;
}

function estimateUnavailableTokenCount(text: string): number {
  return text.length > MAX_TOKENIZER_INPUT_LENGTH
    ? Buffer.byteLength(text, 'utf8')
    : Math.ceil(text.length / 4);
}

class Tokenizer {
  private readonly warnedEncodings = new Set<EncodingName>();
  private tokenizersCache: Partial<Record<EncodingName, AiTokenizer>> = {};
  private loadingPromises: Partial<Record<EncodingName, Promise<void>>> = {};

  /** Pre-loads an encoding so that subsequent getTokenCount calls are accurate. */
  async initEncoding(encoding: EncodingName): Promise<void> {
    if (this.tokenizersCache[encoding]) {
      return;
    }
    if (this.loadingPromises[encoding]) {
      return this.loadingPromises[encoding];
    }
    this.loadingPromises[encoding] = (async () => {
      const data: EncodingData =
        encoding === 'claude'
          ? await import('ai-tokenizer/encoding/claude')
          : await import('ai-tokenizer/encoding/o200k_base');
      this.tokenizersCache[encoding] = new AiTokenizer(data);
    })();
    const loading = this.loadingPromises[encoding];
    /** A failed load must not stay cached, or every later call replays the rejection. */
    loading.catch(() => {
      if (this.loadingPromises[encoding] === loading) {
        delete this.loadingPromises[encoding];
      }
    });
    return loading;
  }

  /** Fire-and-forget warm-up; a load failure is logged instead of surfacing as an unhandled rejection. */
  private warmEncoding(encoding: EncodingName): void {
    this.initEncoding(encoding).catch(() => {
      this.warnCountFailure(encoding);
    });
  }

  /** Returns an initialized, deterministic budgeting counter that throws on tokenizer failure. */
  async createExactTokenCounter(encoding: EncodingName): Promise<(text: string) => number> {
    await this.initEncoding(encoding);
    const tokenizer = this.tokenizersCache[encoding];
    if (!tokenizer) {
      throw new Error(`Tokenizer encoding failed to initialize: ${encoding}`);
    }
    return (text: string): number => {
      try {
        return countBoundedTokens(text, tokenizer);
      } catch (error) {
        this.handleCountError(encoding, tokenizer);
        throw error;
      }
    };
  }

  /** Keeps the request path usable after a tokenizer failure, without mixing partial counts. */
  async createBudgetTokenCounter(
    encoding: EncodingName,
    wrap?: (count: (text: string) => number) => (text: string) => number,
  ): Promise<(text: string) => number> {
    try {
      await this.initEncoding(encoding);
    } catch {
      this.warnCountFailure(encoding);
    }
    if (wrap == null) return (text) => this.getTokenCount(text, encoding);
    const count = wrap((text) => {
      const tokenizer = this.tokenizersCache[encoding];
      if (tokenizer == null) throw new Error('Tokenizer unavailable');
      try {
        return countBoundedTokens(text, tokenizer);
      } catch (error) {
        this.handleCountError(encoding, tokenizer);
        throw error;
      }
    });
    return (text) => {
      try {
        return count(text);
      } catch {
        this.warmEncoding(encoding);
        return estimateUnavailableTokenCount(text);
      }
    };
  }

  getTokenCount(text: string, encoding: EncodingName = 'o200k_base'): number {
    const tokenizer = this.tokenizersCache[encoding];
    if (!tokenizer) {
      this.warmEncoding(encoding);
      return estimateUnavailableTokenCount(text);
    }
    try {
      return countBoundedTokens(text, tokenizer);
    } catch {
      this.handleCountError(encoding, tokenizer);
      return estimateUnavailableTokenCount(text);
    }
  }

  /**
   * Token count for content that must not be estimated, or `undefined` when it
   * cannot be produced, so the caller can omit a figure instead of publishing a
   * guess. Used for a value that is ADDED to exact provider accounting — see the
   * retained tool results of a turn stopped at the tool-call limit — where
   * {@link getTokenCount}'s cold-start/error estimate and chunk-boundary
   * approximation must not be added to exact provider accounting.
   *
   * The input is tokenized whole. Counting it in slices would be cheaper but not
   * exact, since seams can change BPE merges, and this caller needs the real number. It costs
   * ~60 ms/MB for ordinary text but grows quadratically on a long unbroken run, so the
   * caller decides how much work is worth doing, measured by {@link getExactCountWork}
   * (`endpoints.agents.maxRetainedToolCountChars`), rather than a bound here.
   */
  countExactTokens(text: string, encoding: EncodingName = 'o200k_base'): number | undefined {
    if (text.length === 0) {
      return 0;
    }
    const tokenizer = this.tokenizersCache[encoding];
    if (!tokenizer) {
      this.warmEncoding(encoding);
      return undefined;
    }
    try {
      return tokenizer.encode(text, [], []).length;
    } catch {
      this.handleCountError(encoding, tokenizer);
      return undefined;
    }
  }

  private warnCountFailure(encoding: EncodingName): void {
    if (this.warnedEncodings.has(encoding)) {
      return;
    }
    this.warnedEncodings.add(encoding);
    logger.error(
      `[Tokenizer] Token counting unavailable for ${encoding}; exact accounting skipped or estimated`,
    );
  }

  private handleCountError(encoding: EncodingName, tokenizer: AiTokenizer): void {
    this.warnCountFailure(encoding);
    if (this.tokenizersCache[encoding] !== tokenizer) {
      return;
    }
    delete this.tokenizersCache[encoding];
    delete this.loadingPromises[encoding];
    void this.initEncoding(encoding).catch(() => {
      this.warnCountFailure(encoding);
    });
  }
}

const TokenizerSingleton: Tokenizer = new Tokenizer();

/**
 * Counts the number of tokens in a given text using ai-tokenizer with o200k_base encoding.
 * @param text - The text to count tokens in. Defaults to an empty string.
 * @returns The number of tokens in the provided text.
 */
export async function countTokens(text = ''): Promise<number> {
  const count = await TokenizerSingleton.createBudgetTokenCounter('o200k_base');
  return count(text);
}

export default TokenizerSingleton;
