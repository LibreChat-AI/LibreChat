const WHITESPACE = /[ \t\n\r]/;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const LITERAL = /true|false|null/y;
const ESCAPE = /["\\/bfnrt]|u[\da-fA-F]{4}/y;

const matchAt = (pattern: RegExp, text: string, index: number): number => {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0].length ?? 0;
};

/** Offset after the string that starts at `index`, or the negative offset of its first fault, minus one. */
function skipString(text: string, index: number): number {
  for (let i = index + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      return i + 1;
    }
    if (code < 0x20) {
      return -i - 1;
    }
    if (code === 0x5c) {
      const escape = matchAt(ESCAPE, text, i + 1);
      if (escape === 0) {
        return -i - 1;
      }
      i += escape;
    }
  }
  return -text.length - 1;
}

/**
 * Finds where text stops being JSON. `JSON.parse` decides whether it is JSON at all, but its
 * message names a position only for some faults.
 */
export function findJsonFault(text: string): number {
  const closers: string[] = [];
  let expects: 'value' | 'firstItem' | 'key' | 'firstKey' | 'colon' | 'next' = 'value';
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (WHITESPACE.test(char)) {
      i++;
      continue;
    }
    if (expects === 'next') {
      const closer = closers[closers.length - 1];
      if (char === ',' && closer !== undefined) {
        expects = closer === '}' ? 'key' : 'value';
      } else if (char === closer) {
        closers.pop();
      } else {
        return i;
      }
      i++;
      continue;
    }
    if (expects === 'colon') {
      if (char !== ':') {
        return i;
      }
      expects = 'value';
      i++;
      continue;
    }
    if ((expects === 'firstKey' && char === '}') || (expects === 'firstItem' && char === ']')) {
      closers.pop();
      expects = 'next';
      i++;
      continue;
    }
    const isKey: boolean = expects === 'key' || expects === 'firstKey';
    if (char === '"') {
      const end = skipString(text, i);
      if (end < 0) {
        return -end - 1;
      }
      expects = isKey ? 'colon' : 'next';
      i = end;
      continue;
    }
    if (isKey) {
      return i;
    }
    if (char === '{' || char === '[') {
      closers.push(char === '{' ? '}' : ']');
      expects = char === '{' ? 'firstKey' : 'firstItem';
      i++;
      continue;
    }
    const length = matchAt(NUMBER, text, i) || matchAt(LITERAL, text, i);
    if (length === 0) {
      return i;
    }
    expects = 'next';
    i += length;
  }
  return text.length;
}
