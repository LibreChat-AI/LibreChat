/** Line and column as an editor shows them: both start at 1, a column counts UTF-16 units. */
export interface Position {
  line: number;
  column: number;
}

/**
 * Turns offsets into positions. Offsets that only grow are answered in one pass over the
 * text in total; a smaller one starts again from the top.
 */
export function createLocator(text: string): (offset: number) => Position {
  let line = 1;
  let start = 0;
  return (offset) => {
    if (offset < start) {
      line = 1;
      start = 0;
    }
    for (let next = text.indexOf('\n', start); next !== -1 && next < offset; ) {
      line++;
      start = next + 1;
      next = text.indexOf('\n', start);
    }
    return { line, column: offset - start + 1 };
  };
}
