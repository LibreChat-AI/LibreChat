/** A quoted passage and what the person wrote under it. */
export type QuoteReply = { quote: string; reply: string };

/** Constructs that run on to the end of the message, past blank lines, unless they are ended. */
const RUN_ON: { opens: RegExp; ends: (opener: string) => RegExp }[] = [
  {
    opens: /^( {0,3})(`{3,}(?=[^`]*$)|~{3,}|\${2,}(?=[^$]*$))/,
    ends: (opener) => new RegExp(`^ {0,3}\\${opener[0]}{${opener.length},}\\s*$`),
  },
  { opens: /^( {0,3})(<!--)/, ends: () => /-->/ },
  { opens: /^( {0,3})(<\?)/, ends: () => /\?>/ },
  { opens: /^( {0,3})(<!\[CDATA\[)/, ends: () => /\]\]>/ },
  { opens: /^( {0,3})(<![A-Za-z])/, ends: () => />/ },
  {
    opens: /^( {0,3})(<(?:script|pre|style|textarea)(?=[\s>]|$))/i,
    ends: () => /<\/(?:script|pre|style|textarea)>/i,
  },
];

/**
 * Keeps an unfinished code block, formula or HTML block from taking in everything after the
 * reply. A fence at the start of a line is closed. Any other opener is escaped, since its end
 * would have to sit in the list it may belong to.
 */
function contain(reply: string): string {
  const lines = reply.split(/\r\n?|\n/);
  for (let at = 0; at < lines.length; at++) {
    const kind = RUN_ON.find(({ opens }) => opens.test(lines[at]));
    const found = kind?.opens.exec(lines[at]);
    if (!kind || !found) {
      continue;
    }
    const [, indent, opener] = found;
    const fence = opener[0] !== '<';
    const end = kind.ends(opener);
    const last = lines.findIndex((line, i) => i >= (fence ? at + 1 : at) && end.test(line));
    if (last >= 0) {
      at = last;
    } else if (fence && indent === '') {
      lines.push(opener);
      break;
    } else {
      const escaped = fence ? opener.replace(/./g, '\\$&') : `\\${opener}`;
      lines[at] = indent + escaped + lines[at].slice(indent.length + opener.length);
    }
  }
  return lines.join('\n');
}

const toBlockquote = (quote: string): string =>
  quote
    .split(/\r\n?|\n/)
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');

/**
 * The text of a message that answers passages one by one: each passage as a Markdown quote with
 * its reply under it, in order, then the rest of what was written.
 */
export function mergeReplies(text: string, replies: readonly QuoteReply[]): string {
  if (replies.length === 0) {
    return text;
  }
  const blocks = replies.map(
    ({ quote, reply }) => `${toBlockquote(quote)}\n\n${contain(reply.trim())}`,
  );
  if (text.trim() !== '') {
    blocks.push(text);
  }
  return blocks.join('\n\n');
}
