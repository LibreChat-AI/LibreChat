import { applySharedParents, retainSharedParents } from './shareParents';

describe('public playground edges', () => {
  const rows = [
    { messageId: 'original', parentMessageId: 'root' },
    { messageId: 'reply', parentMessageId: 'private-turn' },
    { messageId: 'regeneration', parentMessageId: 'private-turn' },
  ];

  it('retains the published tree across private insertions and regenerations', () => {
    const parents = [
      { messageId: 'reply', parentMessageId: 'original' },
      { messageId: 'regeneration', parentMessageId: 'original' },
    ];
    const published = applySharedParents(rows, parents);
    expect(published.map((row) => row.parentMessageId)).toEqual(['root', 'original', 'original']);
    expect(published[0]).toBe(rows[0]);
    expect(rows[1].parentMessageId).toBe('private-turn');
  });

  it('keeps the original public parent over successive private insertions', () => {
    const original = { messageId: 'reply', parentMessageId: 'original' };
    const repeated = { messageId: 'reply', parentMessageId: 'private' };
    const sibling = { messageId: 'sibling', parentMessageId: 'original' };
    expect(retainSharedParents([original], [repeated, sibling])).toEqual([original, sibling]);
  });

  it('leaves legacy links and explicit republication on the live edges', () => {
    expect(applySharedParents(rows)).toBe(rows);
    expect(applySharedParents(rows, [])).toBe(rows);
  });
});
