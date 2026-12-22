/** The byte order mark, written as a code so that it is not invisible here. */
const BOM = String.fromCharCode(0xfeff);

/** How a file's text was stored, so that saving changes only what the person changed. */
export interface Stored {
  crlf: boolean;
  bom: boolean;
}

/**
 * The text as a text field holds it, which turns every line ending into `\n`. `null` for line
 * endings it could not give back as they were: a lone `\r`, or `\r\n` beside `\n`.
 */
export function toEditable(text: string, bom: boolean): (Stored & { text: string }) | null {
  if (!text.includes('\r')) {
    return { text, crlf: false, bom };
  }
  const joined = text.replace(/\r\n/g, '\n');
  const lines = joined.split('\n').length - 1;
  const ended = text.split('\r\n').length - 1;
  if (joined.includes('\r') || ended !== lines) {
    return null;
  }
  return { text: joined, crlf: true, bom };
}

/** The text to send: line endings and the byte order mark as the file had them. */
export function toStored(text: string, { crlf, bom }: Stored): string {
  const lines = crlf ? text.replace(/\n/g, '\r\n') : text;
  return bom ? `${BOM}${lines}` : lines;
}

type Listed = { path: string; sha256: string }[];

/** Which of `paths` the newest version holds differently from the one editing started from. */
export function touchedBy(base: Listed, newest: Listed, paths: string[]): string[] {
  const before = new Map(base.map(({ path, sha256 }) => [path, sha256]));
  const after = new Map(newest.map(({ path, sha256 }) => [path, sha256]));
  return paths.filter((path) => before.get(path) !== after.get(path));
}
