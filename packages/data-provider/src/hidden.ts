/**
 * Characters that a person cannot see, or that change the order of the text around them: controls,
 * unusual spaces, and those that Unicode says are not displayed. Line breaks and tabs are kept.
 */
const HIDDEN = /((?![\n\t ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800])/u;

const codeOf = (char: string): string =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/** Text that somebody else wrote, in parts. Each hidden character is one of its own, as its code. */
export function splitHidden(text: string): { text: string; isHidden: boolean }[] {
  /** The parts between two hidden characters are at even places. */
  return text
    .split(HIDDEN)
    .map((part, index) =>
      index % 2 === 0 ? { text: part, isHidden: false } : { text: codeOf(part), isHidden: true },
    );
}

/** The same as one text, for a name inside a sentence. */
export const visible = (text: string): string =>
  splitHidden(text)
    .map((part) => (part.isHidden ? `[${part.text}]` : part.text))
    .join('');
