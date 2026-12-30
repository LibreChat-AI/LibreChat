import { visualsPrompt } from './visuals';

/** Each `{...}` example of the text, matched by its brackets. */
function examples(text: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '{' && depth++ === 0) {
      start = index;
    } else if (text[index] === '}' && --depth === 0) {
      found.push(text.slice(start, index + 1));
    }
  }
  return found;
}

describe('visualsPrompt', () => {
  it('shows every kind with an example that is valid JSON of format version 1', () => {
    const read = examples(visualsPrompt).map((text) => JSON.parse(text));
    expect(read.map(({ kind }) => kind)).toEqual([
      'line',
      'compare',
      'flow',
      'timeline',
      'calculator',
    ]);
    expect(read.every(({ v }) => v === 1)).toBe(true);
    expect(visualsPrompt).toContain('- line, area, bar:');
    expect(visualsPrompt).toContain('area chart overlap and do not add up');
  });

  it('stays short, since every chat carries it', () => {
    expect(visualsPrompt.length).toBeLessThan(3_200);
  });
});
