import type { Node } from 'unist';
import { withoutCitations, remarkWithoutCitations, withoutUnfinishedCitation } from '../citations';

/** Each case in both spellings a model writes: the characters themselves, and their escapes. */
const spellings = (text: string): string[] => [
  text,
  text.replace(/[\ue200-\ue206]/g, (mark) => `\\u${mark.charCodeAt(0).toString(16)}`),
];

describe('withoutCitations', () => {
  it.each([
    ['an anchor', 'It shipped.\ue202turn0search0 Next.', 'It shipped. Next.'],
    ['the space before an anchor', 'It shipped \ue202turn0file12.', 'It shipped.'],
    ['anchors in a row', 'Yes.\ue202turn0search0\ue202turn1news3', 'Yes.'],
    ['a group', 'Yes \ue200\ue202turn0search0\ue202turn1ref3\ue201, it did.', 'Yes, it did.'],
    ['a highlight, keeping its words', '\ue203It grew.\ue204\ue202turn0search0', 'It grew.'],
  ])('takes out %s', (_, written, shown) => {
    expect(spellings(written).map(withoutCitations)).toEqual([shown, shown]);
  });

  it.each([
    'The id is turn0search0.',
    'Run turn 0 search 0.',
    'A path: C:\\users\\ue\\file',
    'The escape \\ue100 is another character.',
  ])('leaves %j as it is', (text) => {
    expect(withoutCitations(text)).toBe(text);
  });
});

describe('withoutUnfinishedCitation', () => {
  it('shows no part of a citation at any point while it arrives', () => {
    for (const citation of spellings('\ue200\ue202turn0search12\ue202turn1news3\ue201')) {
      for (let end = 0; end <= citation.length; end += 1) {
        const arrived = `It grew.${citation.slice(0, end)}`;
        expect(withoutCitations(withoutUnfinishedCitation(arrived))).toBe('It grew.');
      }
    }
  });

  it('leaves text that ends like an anchor without its marker', () => {
    expect(withoutUnfinishedCitation('It was his turn')).toBe('It was his turn');
    expect(withoutUnfinishedCitation('See turn0sea')).toBe('See turn0sea');
  });
});

describe('remarkWithoutCitations', () => {
  it('reads text and the address a bare link took the anchor into, and no code', () => {
    const code = { type: 'inlineCode', value: '\\ue202turn0search0' };
    const tree: Node & { children: object[] } = {
      type: 'root',
      children: [
        {
          type: 'link',
          url: 'https://example.test/a\\ue202turn0search0',
          children: [{ type: 'text', value: 'https://example.test/a\\ue202turn0search0' }],
        },
        code,
      ],
    };
    remarkWithoutCitations()(tree);
    expect(tree.children).toEqual([
      {
        type: 'link',
        url: 'https://example.test/a',
        children: [{ type: 'text', value: 'https://example.test/a' }],
      },
      code,
    ]);
  });
});
