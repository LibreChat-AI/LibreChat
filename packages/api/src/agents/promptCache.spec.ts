import { sortNames } from './promptCache';

it('sorts names by code unit, whatever order they come in', () => {
  expect(sortNames(new Set(['b', 'A', 'a']))).toEqual(['A', 'a', 'b']);
});
