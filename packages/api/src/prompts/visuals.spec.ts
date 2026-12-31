import type { AgentInputs } from '@librechat/agents';
import { generateVisualsPrompt, visualsPrompt, withoutVisuals } from './visuals';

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
    expect(read[0].v).toBe(1);
    expect(visualsPrompt).toContain('- line, area, bar:');
    expect(visualsPrompt).toContain('Areas overlap and do not add up');
  });

  it('stays short, since every chat carries it', () => {
    expect(visualsPrompt.length).toBeLessThan(1_800);
  });
});

describe('generateVisualsPrompt', () => {
  const custom = { maxCharacters: 10_000, maxPerAnswer: 3, maxHeight: 500 };
  const alone = generateVisualsPrompt({ kinds: false, custom }) ?? '';
  const both = generateVisualsPrompt({ kinds: true, custom }) ?? '';

  it('is the text for the kinds, or nothing, where agents draw none themselves', () => {
    expect(generateVisualsPrompt({ kinds: true })).toBe(visualsPrompt);
    expect(generateVisualsPrompt({ kinds: false })).toBeUndefined();
  });

  it('names the limits of this deployment', () => {
    for (const text of [alone, both]) {
      expect(text).toContain(
        'Stay under 500 px high and 8000 characters, and at most 3 per answer',
      );
      expect(text).toContain('"kind":"html"');
      expect(text).toContain('prefers-reduced-motion');
    }
  });

  it('prefers the other kinds where both are on, and names none where they are off', () => {
    expect(both).toContain('- html, only for what the other kinds cannot draw');
    expect(both).toContain('"kind":"calculator"');
    expect(both.match(/# Visuals/g)).toHaveLength(1);
    expect(alone).not.toContain('calculator');
  });

  it.each([
    ['the kinds', visualsPrompt],
    ['its own', alone],
    ['both', both],
  ])('is taken out whole for a subagent that may draw %s', (_, text) => {
    const strip = (additional_instructions: string) =>
      withoutVisuals({ additional_instructions } as AgentInputs).additional_instructions;
    expect(strip(`Before.\n\n${text}\n\nAfter.`)).toBe('Before.\n\nAfter.');
    expect(strip(`${text}\n\nAfter.`)).toBe('After.');
    expect(strip(text)).toBeUndefined();
  });
});
