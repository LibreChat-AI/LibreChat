/** What was read from a text that should hold one JSON object. */
export interface JsonReading {
  value: unknown;
  /** The object was closed. Until then more of it may still arrive. */
  closed: boolean;
  /** What stands after the object, once that is closed. */
  rest: string;
}

/** Deep enough for every visual, and far from the depth at which a browser's stack ends. */
const MAX_DEPTH = 12;
/** What stands for a private value that was taken out of a message, such as `[PHONE_1]`. */
const MARKER = /\[[A-Z][A-Z\d_]*_\d+(?:_[a-z]{16})?\]/;
/** One where a bare value should be, with what is left of the value around it. */
const BARE_MARKER = new RegExp(`[^\\s,:"[\\]{}]*${MARKER.source}[^\\s,:"[\\]{}]*`, 'y');
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

class Reader {
  private at = 0;
  constructor(private readonly text: string) {}

  read(): JsonReading {
    this.space();
    if (this.text[this.at] !== '{') {
      return { value: undefined, closed: false, rest: '' };
    }
    const value = this.value(0);
    this.space();
    const rest = this.open ? '' : this.text.slice(this.at);
    return { value, closed: !this.open && rest === '', rest };
  }

  /** The text ended inside something. */
  private open = false;

  private space(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at])) {
      this.at++;
    }
  }

  private value(depth: number): unknown {
    BARE_MARKER.lastIndex = this.at;
    const marker = BARE_MARKER.exec(this.text);
    if (marker) {
      this.at = BARE_MARKER.lastIndex;
      return marker[0];
    }
    const next = this.text[this.at];
    if (next === '"') {
      return this.string();
    }
    if ((next === '{' || next === '[') && depth < MAX_DEPTH) {
      return next === '{' ? this.object(depth + 1) : this.array(depth + 1);
    }
    return this.word();
  }

  private object(depth: number): Record<string, unknown> {
    const entries: [string, unknown][] = [];
    this.at++;
    while (this.more('}')) {
      if (this.text[this.at] !== '"') {
        this.word();
        continue;
      }
      const key = this.string();
      this.space();
      if (this.text[this.at] !== ':') {
        continue;
      }
      this.at++;
      this.space();
      if (this.at === this.text.length) {
        this.open = true;
        break;
      }
      entries.push([key, this.value(depth)]);
    }
    return Object.fromEntries(entries);
  }

  private array(depth: number): unknown[] {
    const items: unknown[] = [];
    this.at++;
    while (this.more(']')) {
      items.push(this.value(depth));
    }
    return items;
  }

  /** Moves to the next entry, and over the end of the list. False when there is none. */
  private more(end: '}' | ']'): boolean {
    this.space();
    while (this.text[this.at] === ',') {
      this.at++;
      this.space();
    }
    if (this.at >= this.text.length) {
      this.open = true;
      return false;
    }
    if (this.text[this.at] === end) {
      this.at++;
      return false;
    }
    return true;
  }

  private string(): string {
    let value = '';
    for (this.at++; this.at < this.text.length; this.at++) {
      const character = this.text[this.at];
      if (character === '"') {
        this.at++;
        return value;
      }
      if (character !== '\\') {
        value += character;
        continue;
      }
      const escape = this.text[++this.at];
      if (escape === 'u') {
        const code = this.text.slice(this.at + 1, this.at + 5);
        if (/^[\da-f]{4}$/i.test(code)) {
          value += String.fromCharCode(parseInt(code, 16));
          this.at += 4;
        }
      } else if (escape !== undefined) {
        value += ESCAPES[escape] ?? escape;
      }
    }
    this.open = true;
    return value;
  }

  /** A number, a literal, or something that is neither and reads as nothing. */
  private word(): unknown {
    const start = this.at;
    while (this.at < this.text.length && !/[,\]}\s]/.test(this.text[this.at])) {
      this.at++;
    }
    /* A stray closing bracket is no value, and must not hold the reader in place. */
    if (this.at === start) {
      this.at++;
      return null;
    }
    const word = this.text.slice(start, this.at);
    if (this.at === this.text.length) {
      this.open = true;
      return undefined;
    }
    if (NUMBER.test(word)) {
      return Number(word);
    }
    if (word === 'true') {
      return true;
    }
    return word === 'false' ? false : null;
  }
}

/** Whether a value that was read stands for one that is hidden. */
export const isHidden = (value: unknown): boolean =>
  typeof value === 'string' && MARKER.test(value);

/**
 * Reads one JSON object from a text that may still be arriving, or that had something in it
 * replaced. A value it cannot read becomes `null` and the rest is kept, and the marker of a
 * hidden one is read as text, so neither takes the whole object away.
 */
export const readJson = (text: string): JsonReading => new Reader(text).read();
