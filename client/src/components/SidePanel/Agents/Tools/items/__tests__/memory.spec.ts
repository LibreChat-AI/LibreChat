import { MemoryAccess } from 'librechat-data-provider';
import type { MemoryChoice } from '../memory';
import { getMemoryChoice, getMemoryFields } from '../memory';

describe('memory choice', () => {
  it.each<[MemoryChoice | undefined, boolean, MemoryAccess | null | undefined]>([
    ['update', true, undefined],
    ['update', true, MemoryAccess.read],
    ['none', true, MemoryAccess.none],
    ['none', false, MemoryAccess.none],
    ['read', false, MemoryAccess.read],
    [undefined, false, undefined],
    [undefined, false, null],
  ])('is %s with the tool %s and the field %s', (choice, memory, memory_access) => {
    expect(getMemoryChoice({ memory, memory_access })).toBe(choice);
  });

  it.each<MemoryChoice>(['update', 'read', 'none'])('reads back %s as it was stored', (choice) => {
    expect(getMemoryChoice(getMemoryFields(choice))).toBe(choice);
  });

  it('falls back to reading when the tool of an updating agent is taken off', () => {
    expect(getMemoryChoice({ ...getMemoryFields('update'), memory: false })).toBe('read');
  });
});
