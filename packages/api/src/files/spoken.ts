/** The first line of a `visual` block: the marks of quotes and lists before it, and its fence. */
const OPENING =
  /^((?:[ \t]*>)*)([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})[ \t]*visual(?:\s|$)/;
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

/** A line of a block without the marks of the quote around it, or `null` where the quote or the
 *  list ends, which also ends a block that has no closing fence. */
function lineWithin(line: string, quotes: number, indent: number): string | null {
  let rest = line;
  for (let level = 0; level < quotes; level++) {
    const mark = /^[ \t]*>/.exec(rest);
    if (!mark) {
      return null;
    }
    rest = rest.slice(mark[0].length);
  }
  const text = rest.trimStart();
  return text === '' || rest.length - text.length >= indent ? text.trimEnd() : null;
}

/**
 * The text a voice reads for an answer: one sentence in place of each drawing, the `visual` block
 * that `@librechat/chat` draws.
 */
export function toSpokenText(text: string): string {
  const lines = text.split('\n');
  const spoken: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const opening = OPENING.exec(lines[at]);
    if (!opening) {
      spoken.push(lines[at]);
      continue;
    }
    const [, quote, mark, fence] = opening;
    const quotes = quote.split('>').length - 1;
    const block: string[] = [];
    let line: string | null = '';
    while (at + 1 < lines.length) {
      line = lineWithin(lines[at + 1], quotes, mark.length);
      if (line === null) {
        break;
      }
      at++;
      if (line.startsWith(fence) && line === fence[0].repeat(line.length)) {
        break;
      }
      block.push(line);
    }
    spoken.push(quote + mark + sentenceOf(block.join('\n')));
  }
  return spoken.join('\n');
}
