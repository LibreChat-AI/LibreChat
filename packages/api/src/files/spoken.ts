/** A fenced `visual` block, also in a quote or a list, up to its closing fence or the end. */
const BLOCK =
  /^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})[ \t]*visual(?:[ \t\r][^\n]*)?\n([\s\S]*?)(?:^[ \t>]*\2[`~]*[ \t\r]*$|(?![\s\S]))/gm;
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

/** The text a voice reads for an answer: one sentence in place of each drawing, the `visual` block
 *  that `@librechat/chat` draws. */
export const toSpokenText = (text: string): string =>
  text.replace(BLOCK, (_, lead: string, _fence: string, body: string) => lead + sentenceOf(body));
