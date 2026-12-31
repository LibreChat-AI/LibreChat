import type { DataComponent } from './presentation';
import { renderRichAnswer } from './render';
import { splitVisuals } from './visual';

const fence = (block: unknown) => `\`\`\`visual\n${JSON.stringify(block)}\n\`\`\``;
const bar = {
  v: 1,
  kind: 'bar',
  title: 'Costs',
  summary: 'Hosting costs most.',
  unit: '$',
  x: ['Hosting', 'Mail'],
  series: [{ name: '2026', values: [1200, 300] }],
};
const table = (parts: (string | DataComponent)[]) =>
  parts.find((part) => typeof part !== 'string' && part.type === 'table');

describe('splitVisuals', () => {
  it('puts a chart between the text around it, with its sentence above', () => {
    expect(splitVisuals(`Before.\n\n${fence(bar)}\n\nAfter.`)).toEqual([
      'Before.\n\nHosting costs most.',
      {
        type: 'chart',
        title: 'Costs',
        chart: {
          type: 'bar',
          series: [
            {
              name: '2026',
              data: [
                { label: 'Hosting', value: 1200 },
                { label: 'Mail', value: 300 },
              ],
            },
          ],
          axis_config: { categories: ['Hosting', 'Mail'], y_label: '$' },
        },
      },
      'After.',
    ]);
  });

  it.each([
    [
      'an estimate',
      { series: [{ name: '2026', values: [1200, 300], projectedFrom: 1 }] },
      '$300 (estimate)',
    ],
    ['a value that is missing', { series: [{ name: '2026', values: [1200, null] }] }, '–'],
    ['a label Slack has no room for', { x: ['Hosting', 'Mail for the whole company'] }, '$300'],
    [
      'more points than Slack takes',
      {
        x: Array.from({ length: 21 }, (_, index) => `Day ${index}`),
        series: [{ name: '2026', values: Array(21).fill(1) }],
      },
      '$1',
    ],
  ])('makes a table of a chart with %s', (_name, change, value) => {
    const parts = splitVisuals(fence({ ...bar, ...change }));
    expect(table(parts)).toMatchObject({ title: 'Costs', columns: ['\u00A0', '2026'] });
    expect(JSON.stringify(table(parts))).toContain(JSON.stringify(value));
  });

  it('keeps a title above the chart that Slack would cut', () => {
    const title = `Costs of ${'very '.repeat(12)}long names`;
    const [text, chart] = splitVisuals(fence({ ...bar, title }));
    expect(text).toBe(`**${title}**\n\nHosting costs most.`);
    expect(chart).toMatchObject({ type: 'chart', title: expect.stringMatching(/^.{1,49}…$/) });
  });

  it('makes tables of a comparison, a timeline and a calculator', () => {
    const compare = {
      kind: 'compare',
      title: 'Hosting',
      options: [{ name: 'Shared' }, { name: 'Managed', recommended: true }],
      rows: [{ label: 'Backups', values: [false, 'Daily'] }],
    };
    expect(splitVisuals(fence(compare))).toEqual([
      {
        type: 'table',
        title: 'Hosting',
        columns: ['\u00A0', 'Shared', 'Managed (recommended)'],
        rows: [['Backups', 'no', 'Daily']],
      },
    ]);
    const timeline = {
      kind: 'timeline',
      title: 'Move',
      events: [
        { when: 'Mar 3', title: 'Pack', state: 'done' },
        { title: 'Drive', detail: 'By van', state: 'next' },
      ],
    };
    expect(splitVisuals(fence(timeline))).toEqual([
      {
        type: 'table',
        title: 'Move',
        columns: ['When', 'What', 'State'],
        rows: [
          ['Mar 3', 'Pack', 'Done'],
          ['–', 'Drive: By van', 'Next'],
        ],
      },
    ]);
    const calculator = {
      kind: 'calculator',
      title: 'Savings',
      inputs: [{ id: 'm', label: 'Per month', min: 0, max: 100, step: 1, value: 50, unit: '$' }],
      outputs: [{ label: 'Per year', formula: 'm * 12', unit: '$', decimals: 0 }],
    };
    expect(splitVisuals(fence(calculator))).toEqual([
      'The sliders are in the chat in the browser.',
      {
        type: 'table',
        title: 'Savings',
        columns: ['\u00A0', 'Value'],
        rows: [
          ['Per month', '$50'],
          ['Per year', '$600'],
        ],
      },
    ]);
  });

  it('writes a flow as a list of where each step leads', () => {
    const flow = {
      kind: 'flow',
      title: 'Refund',
      nodes: [
        { id: 'a', label: 'Ask', type: 'start' },
        { id: 'b', label: 'Paid *by card*?', type: 'decision' },
        { id: 'c', label: 'Done', type: 'end' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', label: 'yes' },
      ],
    };
    expect(splitVisuals(fence(flow))).toEqual([
      '**Refund**\n\n- Ask → Paid \\*by card\\*?\n- Paid \\*by card\\*? yes → Done\n- Done',
    ]);
  });

  it('puts the chart of a list below the list', () => {
    const block = fence(bar).replace(/\n/g, '\n  ');
    expect(splitVisuals(`- One\n\n  ${block}\n- Two`)).toEqual([
      '- One\n\n  Hosting costs most.\n- Two',
      expect.objectContaining({ type: 'chart' }),
    ]);
  });

  it('gives every message the targets of its links', () => {
    const parts = splitVisuals(
      `See [the bill][1].\n\n${fence(bar)}\n\nAnd [mail][2].\n\n[1]: https://a.example\n[2]: https://b.example`,
    );
    const targets = '[1]: https://a.example\n[2]: https://b.example';
    expect(parts[0]).toBe(`See [the bill][1].\n\nHosting costs most.\n\n${targets}`);
    expect(parts[2]).toContain('And [mail][2].');
    expect(splitVisuals(`[The bill][1]\n\n${fence(bar)}\n\n[1]: https://a.example`)).toEqual([
      '[The bill][1]\n\nHosting costs most.\n\n[1]: https://a.example',
      expect.objectContaining({ type: 'chart' }),
    ]);
  });

  it('keeps the first spaces of code that follows', () => {
    expect(splitVisuals(`${fence(bar)}\n\n    npm start`)[2]).toBe('    npm start');
  });

  it('shows what a newer version says in words', () => {
    const block = { v: 2, kind: 'globe', title: 'Offices', summary: 'We have three.' };
    expect(splitVisuals(fence(block))).toEqual(['**Offices**\n\nWe have three.']);
  });

  it('keeps the words of a block that was cut off, and leaves out one that has none', () => {
    expect(
      splitVisuals('A\n\n```visual\n{"title":"Costs","summary":"Most is hosting.","x":["H'),
    ).toEqual(['A\n\n**Costs**\n\nMost is hosting.']);
    expect(splitVisuals('A\n\n```visual\n{"v":1,"ki')).toEqual(['A']);
    expect(splitVisuals('A\n\n```visual\n{"v":1,"kind":"bar","x":["Hosting","Ma')).toEqual(['A']);
    expect(splitVisuals('```visual\n{')).toEqual([]);
  });

  it('leaves an example, other code and a block without words as they are', () => {
    for (const text of [
      `\`\`\`\`md\n${fence(bar)}\n\`\`\`\``,
      '```visual-basic\nDim x\n```',
      'Use ```visual``` for this.',
      '```visual\nnot json\n```',
    ]) {
      expect(splitVisuals(text)).toEqual([text]);
    }
  });
});

describe('a visual in a Slack message', () => {
  it('becomes a message of its own, with every value for a client that shows no charts', () => {
    const messages = renderRichAnswer(`Before.\n\n${fence(bar)}\n\nAfter.`);
    expect(messages.map(({ blocks }) => blocks?.map(({ type }) => type))).toEqual([
      ['section', 'section'],
      ['data_visualization'],
      ['section'],
    ]);
    expect(messages[1].plain).toContain('2026: Hosting: 1200; Mail: 300');
    expect(messages.some(({ degraded }) => degraded)).toBe(false);
    expect(JSON.stringify(messages)).not.toContain('"kind"');
  });

  it.each([
    ['a chart', fence(bar)],
    ['a chart that was cut off', '```visual\n{"title":"Costs","x":["H'],
    ['a block that was cut off before its first word', '```visual\n{'],
  ])('keeps the notice at the end after %s', (_name, text) => {
    const messages = renderRichAnswer(text, false, '\n\nOne file was left out.');
    const last = messages[messages.length - 1];
    expect(last.plain).toMatch(/One file was left out\.$/);
    expect(JSON.stringify(last.blocks)).toContain('One file was left out.');
  });

  it('shows the rows of a table at once, where Slack would show five', () => {
    const x = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];
    const series = [{ name: 'Sign-ups', values: [1, 2, 3, 4, 5, 6], projectedFrom: 5 }];
    const [message] = renderRichAnswer(fence({ kind: 'line', title: 'Sign-ups', x, series }));
    expect(message.blocks).toEqual([
      expect.objectContaining({ type: 'data_table', page_size: 25 }),
    ]);
  });

  it('stands before a presentation, and never empties an answer', () => {
    const view = '```librechat-presentation\n{"version":1,"blocks":[{"type":"divider"}]}\n```';
    const types = renderRichAnswer(`${fence(bar)}\n\n${view}`).flatMap(({ blocks = [] }) =>
      blocks.map(({ type }) => type),
    );
    expect(types).toEqual(['section', 'data_visualization', 'divider']);
    expect(renderRichAnswer('```visual\n{')[0].plain).toBe(renderRichAnswer('')[0].plain);
  });
});
