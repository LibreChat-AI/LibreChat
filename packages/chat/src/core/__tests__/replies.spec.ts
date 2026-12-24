import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { mergeReplies } from '../turns/replies';

/** The blocks a reader gets at the top level of the message, in order. */
const read = (text: string) =>
  fromMarkdown(text, { extensions: [math()], mdastExtensions: [mathFromMarkdown()] }).children;

describe('mergeReplies', () => {
  it('puts each reply under its passage, and the message box last', () => {
    expect(
      mergeReplies('Then write it.', [
        { quote: 'First line\r\nsecond line\n\nlast line', reply: ' Is that so?\n' },
        { quote: 'gamma', reply: 'Drop it.' },
      ]),
    ).toBe(
      '> First line\n> second line\n>\n> last line\n\nIs that so?\n\n> gamma\n\nDrop it.\n\nThen write it.',
    );
  });

  it('goes out without anything in the message box, and leaves a message without replies alone', () => {
    expect(mergeReplies('  ', [{ quote: 'a', reply: 'b' }])).toBe('> a\n\nb');
    expect(mergeReplies('  as typed ', [])).toBe('  as typed ');
  });

  it.each([
    ['a code block', '```js\nconst a = 1;'],
    ['a code block with tildes', '~~~~\ncode\n~~~'],
    ['an indented code block', 'text\n\n  ```\ncode'],
    ['a code block left open in a list', '1. item\n\n   ```\ncode after the list'],
    ['a formula', '$$\nx = 1'],
    ['a comment', '<!-- later'],
    ['a preformatted block', '<pre>\ntext'],
    ['an instruction', '<?php\necho 1;'],
    ['a declaration', '<!DOCTYPE'],
    ['two of them', '  ```\n<!-- both'],
    ['a list', '- one\n- two'],
    ['a heading line', 'text\n---'],
  ])('keeps %s from taking in what follows', (_name, reply) => {
    const text = mergeReplies('the message box', [
      { quote: reply, reply },
      { quote: 'next passage', reply: 'next reply' },
    ]);
    const nodes = read(text);
    expect(nodes[0].type).toBe('blockquote');
    expect(nodes[1].type).not.toBe('blockquote');
    expect(nodes.slice(-3).map((node) => node.type)).toEqual([
      'blockquote',
      'paragraph',
      'paragraph',
    ]);
    expect(nodes[nodes.length - 3].position?.start.offset).toBe(text.indexOf('> next passage'));
  });

  it('leaves blocks alone that end by themselves', () => {
    const reply = '```\n<!-- code -->\n$$\n```\n\n<!-- note -->\n\n$$\nx\n$$';
    expect(mergeReplies('', [{ quote: 'q', reply }])).toBe(`> q\n\n${reply}`);
  });
});
