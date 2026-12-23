import type { ReactNode } from 'react';

/**
 * Characters that a person cannot see, or that change the order of the text around them: controls,
 * unusual spaces, and those that Unicode says are not displayed. Line breaks and tabs are kept.
 */
const HIDDEN = /((?![\n\t ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800])/u;

const codeOf = (char: string) =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/** The same for a name inside a sentence. */
export const visible = (text: string): string =>
  text
    .split(HIDDEN)
    .map((part, i) => (i % 2 === 0 ? part : `[${codeOf(part)}]`))
    .join('');

/** Text that somebody else wrote and a person decides about, with everything hidden made visible. */
export default function reveal(text: string): ReactNode {
  return text.split(HIDDEN).map((part, i) =>
    /** The parts between two hidden characters are at even places. */
    i % 2 === 0 ? (
      part
    ) : (
      <span
        key={i}
        className="border-status-warning-border bg-status-warning-subtle text-status-warning mx-0.5 rounded border px-1"
      >
        {codeOf(part)}
      </span>
    ),
  );
}
