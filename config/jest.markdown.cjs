/**
 * The Markdown parser that `packages/api` reads answers with, and what it is made of. They are ES
 * modules only, so every Jest setup that loads that package has to transform them.
 */
module.exports = [
  'mdast-util-[^/]+',
  'micromark[^/]*',
  'unist-util-[^/]+',
  'character-(?:entities|reference)[^/]*',
  'is-(?:alphanumerical|alphabetical|decimal|hexadecimal)',
  'decode-named-character-reference',
  'escape-string-regexp',
  'longest-streak',
  'markdown-table',
  'ccount',
  'devlop',
  'zwitch',
];
