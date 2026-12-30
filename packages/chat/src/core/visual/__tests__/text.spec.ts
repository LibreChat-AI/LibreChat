import { visualsToSpeech, visualsToText } from '../text';
import { buildClipboardText } from '../../clipboard';

const fence = (value: unknown, indent = '') =>
  ['```visual', JSON.stringify(value), '```'].map((line) => indent + line).join('\n');

const bar = {
  kind: 'bar',
  title: 'Costs',
  summary: 'Hosting costs most.',
  unit: '$',
  x: ['Hosting', 'Mail | news'],
  series: [{ name: '2026', values: [1200, null] }],
};

const BAR_TEXT = `**Costs**

Hosting costs most.

|  | 2026 |
| --- | --- |
| Hosting | $1,200 |
| Mail \\| news | – |`;

describe('visualsToText', () => {
  it('writes a visual as its sentence and a table', () => {
    expect(visualsToText(`Before\n\n${fence(bar)}\n\nAfter`)).toBe(
      `Before\n\n${BAR_TEXT}\n\nAfter`,
    );
  });

  it('keeps the place of a visual in a list', () => {
    const text = visualsToText(`- One\n\n${fence(bar, '  ')}\n\n- Two`);
    expect(text).toContain('\n  **Costs**\n  \n  Hosting costs most.');
    expect(text.endsWith('\n\n- Two')).toBe(true);
  });

  it('writes a flow as where each box leads', () => {
    const text = visualsToText(
      fence({
        kind: 'flow',
        nodes: [
          { id: 'a', label: 'Paid?', type: 'decision' },
          { id: 'b', label: 'Send', detail: 'by post' },
        ],
        edges: [{ from: 'a', to: 'b', label: 'yes' }],
      }),
    );
    expect(text).toContain('| Paid? | yes → Send |');
    expect(text).toContain('| Send (by post) |  |');
  });

  it('writes what a calculator starts with, and an estimate as one', () => {
    expect(
      visualsToText(
        fence({
          kind: 'calculator',
          inputs: [{ id: 'n', label: 'People', min: 1, max: 9, value: 4 }],
          outputs: [{ label: 'Price', formula: 'n * 12', unit: '$', decimals: 0 }],
        }),
      ),
    ).toContain('| People | 4 |\n| Price | $48 |');
    expect(
      visualsToText(fence({ ...bar, series: [{ name: 'Sum', values: [1, 2], projectedFrom: 1 }] })),
    ).toContain('$2 (estimate)');
  });

  it('says that a value is hidden, and that areas do not add up', () => {
    const area = {
      kind: 'area',
      x: ['Q1', 'Q2'],
      series: [
        { name: 'A', values: ['[PHONE_1]', 2] },
        { name: 'B', values: [3, null] },
      ],
    };
    const text = visualsToText(fence(area));
    expect(text).toContain('| Q1 | hidden | 3 |\n| Q2 | 2 | – |');
    expect(text).toContain('The areas overlap. They do not add up to a total.');
    expect(visualsToText(fence({ ...area, kind: 'line' }))).not.toContain('overlap');
    expect(visualsToText(fence({ ...area, series: [area.series[1]] }))).not.toContain('overlap');
  });

  it('keeps the sentence of a newer version', () => {
    expect(visualsToText(fence({ ...bar, v: 9 }))).toBe('**Costs**\n\nHosting costs most.');
  });

  it('leaves other code, an unreadable block and a longer name alone', () => {
    for (const text of [
      '```json\n{"kind":"bar"}\n```',
      '```visual\nnot json\n```',
      '```visual-basic\nDim x\n```',
      `\`\`\`\`md\n${fence(bar)}\n\`\`\`\``,
    ]) {
      expect(visualsToText(text)).toBe(text);
    }
  });

  it('says one sentence to a voice', () => {
    expect(visualsToSpeech(`Look:\n\n${fence(bar)}\n\nDone.`)).toBe(
      'Look:\n\nHosting costs most.\n\nDone.',
    );
  });
});

describe('copying a message with a visual', () => {
  it('copies a reply with its words and a prompt as it was typed', () => {
    const text = fence(bar);
    expect(buildClipboardText({ text, isCreatedByUser: false })).toBe(BAR_TEXT);
    expect(buildClipboardText({ text, isCreatedByUser: true })).toBe(text);
  });
});
