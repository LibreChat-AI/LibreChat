import diff from '../diff';

const MARKS = { context: ' ', add: '+', del: '-', hunk: '@' };

const draw = (before: string, after: string) =>
  diff(before, after).lines.map(({ type, text }) => `${MARKS[type]}${text}`);

describe('diff', () => {
  it.each([
    ['a replaced line', 'a\nb\nc', 'a\nx\nc', [' a', '-b', '+x', ' c']],
    ['an added line', 'a\nb', 'a\nb\nc', [' a', ' b', '+c']],
    ['a removed line', 'a\nb\nc', 'a\nc', [' a', '-b', ' c']],
    ['an added copy of the last line', 'a\nb', 'a\nb\nb', [' a', ' b', '+b']],
    [
      'only three lines of context around a change',
      '1\n2\n3\n4\n5\n6\n7\n8',
      '1\n2\n3\n4\nx\n6\n7\n8',
      [' 2', ' 3', ' 4', '-5', '+x', ' 6', ' 7', ' 8'],
    ],
  ])('draws %s', (_name, before, after, expected) => {
    expect(draw(before, after)).toEqual(expected);
  });

  it('counts no change for texts that are the same', () => {
    expect(diff('a\nb', 'a\nb')).toMatchObject({ additions: 0, deletions: 0 });
  });
});
