import { toSpokenText } from './spoken';

const bar = {
  v: 1,
  kind: 'bar',
  title: 'Costs',
  summary: 'Hosting costs "most".',
  x: ['Hosting'],
  series: [{ name: '2026', values: [1200] }],
};
const fence = (block: unknown, language = 'visual') =>
  `\`\`\`${language}\n${typeof block === 'string' ? block : JSON.stringify(block, null, 1)}\n\`\`\``;

describe('toSpokenText', () => {
  it('reads the sentence of each drawing and the text around them', () => {
    const { summary: _, ...untold } = bar;
    expect(toSpokenText(`Look:\n\n${fence(bar)}\n\nAnd:\n\n${fence(untold)}\n\nDone.`)).toBe(
      'Look:\n\nHosting costs "most".\n\nAnd:\n\nCosts\n\nDone.',
    );
  });

  it('reads the title where the sentence is blank', () => {
    expect(toSpokenText(fence({ title: 'Costs', summary: '  ' }))).toBe('Costs');
  });

  it('reads it in a list, in a quote and behind other marks and line ends', () => {
    const lines = JSON.stringify(bar, null, 1).split('\n');
    expect(toSpokenText(`- One\n  ~~~ visual\n  ${lines.join('\n  ')}\n  ~~~\n- Two`)).toBe(
      '- One\n  Hosting costs "most".\n- Two',
    );
    expect(toSpokenText(`> \`\`\`visual\n> ${lines.join('\n> ')}\n> \`\`\`\nAfter`)).toBe(
      '> Hosting costs "most".\nAfter',
    );
    expect(toSpokenText(`${fence(bar)}\n\nDone.`.replace(/\n/g, '\r\n'))).toBe(
      'Hosting costs "most".\r\n\r\nDone.',
    );
  });

  it('says what there is of a block that was cut off or is not quite JSON', () => {
    expect(
      toSpokenText('```visual\n{"title":"Costs","summary":"Hosting costs most.","x":["Ho'),
    ).toBe('Hosting costs most.');
    expect(toSpokenText(fence('{"summary":"Call [PHONE_1].","x":[[PHONE_1]]}'))).toBe(
      'Call [PHONE_1].',
    );
    expect(toSpokenText(`Before\n\n${fence('{"kind":"bar"}')}\n\nAfter`)).toBe(
      'Before\n\n\n\nAfter',
    );
  });

  it('goes on after the quote that a block without an end stands in', () => {
    const open = '> ```visual\n> {"title":"Costs"}';
    expect(toSpokenText(`${open}\n\nThis is read too.`)).toBe('> Costs\n\nThis is read too.');
  });

  it('leaves everything else as it is', () => {
    for (const text of [
      'A `visual` is a drawing.',
      fence('{"summary":"No"}', 'json'),
      fence('Dim summary', 'visual-basic'),
      `\`${fence(fence(bar), 'markdown')}\``,
    ]) {
      expect(toSpokenText(text)).toBe(text);
    }
  });
});
