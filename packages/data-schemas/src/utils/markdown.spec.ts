import { replaceCodeBlocks } from './markdown';

const read = (text: string) => replaceCodeBlocks(text, 'visual', (code) => `<${code}>`);

describe('replaceCodeBlocks', () => {
  it('replaces each block of the language and keeps the text around them', () => {
    expect(read('A\n\n```visual\n1\n2\n```\n\nB\n\n~~~ visual wide\n3\n~~~\nC')).toBe(
      'A\n\n<1\n2>\n\nB\n\n<3>\nC',
    );
  });

  it('finds a block in a list and in a quote, without their marks', () => {
    expect(read('- A\n\n  ```visual\n  1\n  2\n  ```\n- B')).toBe('- A\n\n  <1\n2>\n- B');
    expect(read('> ```visual\n> 1\n> 2\n> ```\n\nB')).toBe('> <1\n2>\n\nB');
  });

  it('ends a block without a closing fence where its list, its quote or the text ends', () => {
    expect(read('> ```visual\n> 1\n\nB')).toBe('> <1>\n\nB');
    expect(read('- ```visual\n  1\n\nB')).toMatch(/^- <1\s*>\s*B$/);
    expect(read('```visual\n1')).toBe('<1>');
  });

  it('takes a fence that stands further in than its block', () => {
    expect(read('  ```visual\n1\n```\nB')).toBe('  <1>\nB');
  });

  it('leaves examples in another block, other languages and plain words', () => {
    for (const text of [
      '````markdown\n```visual\n1\n```\n````',
      '```visual-basic\n1\n```',
      '```json\nvisual\n```',
      'A `visual` drawing',
      'Nothing to see',
    ]) {
      expect(read(text)).toBe(text);
    }
  });
});
