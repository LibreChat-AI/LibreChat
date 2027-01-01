import { VISUAL_LIMITS, readVisual } from './format';
import { readJson } from './json';

const line = {
  v: 1,
  kind: 'line',
  title: 'Sign-ups',
  summary: 'They rise.',
  x: ['Jan', 'Feb', 'Mar'],
  series: [{ name: 'Sign-ups', values: [1, 2, 3], projectedFrom: 2 }],
};
const flow = {
  kind: 'flow',
  nodes: [
    { id: 'a', label: 'Start', type: 'start' },
    { id: 'b', label: 'End', type: 'end' },
  ],
  edges: [{ from: 'a', to: 'b' }],
};
const read = (value: unknown) => readVisual(JSON.stringify(value));

describe('readJson', () => {
  it('reads what JSON.parse reads', () => {
    const value = {
      text: 'a "b" \\ \n é \u00fc',
      list: [1, -2.5, 1e3, true, false, null, [], {}],
      deep: { a: { b: ['c'] } },
    };
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
      expect(readJson(text)).toEqual({ value, closed: true, rest: '' });
    }
  });

  it('gives back what stands after the object once that is closed', () => {
    expect(readJson('{"a":1}\n<p>{}</p>')).toEqual({
      value: { a: 1 },
      closed: false,
      rest: '<p>{}</p>',
    });
    expect(readJson('{"a":"<p>').rest).toBe('');
  });

  it('reads every beginning of a text without failing', () => {
    const text = JSON.stringify(line);
    for (let end = 0; end < text.length; end++) {
      expect(readJson(text.slice(0, end)).closed).toBe(false);
    }
  });

  it('leaves out a number that may still grow', () => {
    expect(readJson('{"a":[1,2').value).toEqual({ a: [1, undefined] });
  });

  it('reads a value it does not know as nothing and goes on', () => {
    expect(readJson('{"a":[1,what?,3],"b":2}').value).toEqual({ a: [1, null, 3], b: 2 });
  });

  it.each(['[PHONE_1]', '[CARD_12_abcdefghijklmnop]', '24[PHONE_1]', '[PHONE_1].50'])(
    'keeps the marker of a hidden value as one text: %s',
    (marker) => {
      expect(readJson(`{"a":[1,${marker},3],"b":${marker}}`)).toEqual({
        value: { a: [1, marker, 3], b: marker },
        closed: true,
        rest: '',
      });
    },
  );

  it('comes to an end on brackets that do not fit', () => {
    for (const text of ['{]]]}', '{"a":}}', '{"a":[}]', '{{{{', '{"a" "b"}', '{,,,}']) {
      expect(() => readJson(text)).not.toThrow();
    }
  });

  it('sets no prototype', () => {
    const { value } = readJson('{"__proto__":{"kind":"line"}}');
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });

  it('stops at a depth no visual has', () => {
    expect(() => readJson('{"a":' + '['.repeat(20_000))).not.toThrow();
  });
});

describe('readVisual', () => {
  it('reads a whole chart', () => {
    const reading = read(line);
    expect(reading).toMatchObject({ whole: true, drawable: true, title: 'Sign-ups' });
    expect(reading.visual).toMatchObject({
      kind: 'line',
      x: ['Jan', 'Feb', 'Mar'],
      series: [{ name: 'Sign-ups', values: [1, 2, 3], projectedFrom: 2, color: 0 }],
    });
  });

  it('reads a chart that is still being written', () => {
    const text = JSON.stringify(line);
    const { visual, whole, drawable } = readVisual(text.slice(0, text.indexOf(',3]') + 1));
    expect({ whole, drawable }).toEqual({ whole: false, drawable: true });
    expect(visual).toMatchObject({ series: [{ values: [1, 2] }] });
  });

  it('draws a flow only once its arrows are there', () => {
    const text = JSON.stringify(flow);
    expect(readVisual(text.slice(0, -1)).drawable).toBe(false);
    expect(readVisual(text).drawable).toBe(true);
  });

  it('drops an arrow to a box that is not there and a second box with the same id', () => {
    const reading = read({
      ...flow,
      nodes: [...flow.nodes, { id: 'a', label: 'Again' }],
      edges: [...flow.edges, { from: 'a', to: 'nowhere' }],
    });
    expect(reading.visual).toMatchObject({ nodes: { length: 2 }, edges: { length: 1 } });
  });

  it('does not draw a newer version or an unknown kind, and keeps their sentence', () => {
    expect(read({ ...line, v: 2 })).toMatchObject({ visual: null, summary: 'They rise.' });
    expect(read({ ...line, kind: 'globe' })).toMatchObject({ visual: null, title: 'Sign-ups' });
  });

  it.each(['[PHONE_1]', '"[PHONE_1]"', '24[PHONE_1]'])(
    'keeps the drawing when a value was replaced by a marker: %s',
    (marker) => {
      const text = JSON.stringify(line).replace('[1,2,3]', `[1,${marker},null]`);
      const { visual, drawable } = readVisual(text);
      expect(drawable).toBe(true);
      expect(visual).toMatchObject({ series: [{ values: [1, null, null], hidden: [1] }] });
    },
  );

  it.each([
    ['points', { ...line, x: Array(VISUAL_LIMITS.points + 1).fill('a') }],
    ['series', { ...line, series: Array(VISUAL_LIMITS.series + 1).fill(line.series[0]) }],
    ['a label', { ...line, x: ['a'.repeat(VISUAL_LIMITS.label + 1), 'b', 'c'] }],
    ['the title', { ...line, title: 'a'.repeat(VISUAL_LIMITS.title + 1) }],
    ['more values than points', { ...line, x: ['Jan'] }],
    ['boxes', { ...flow, nodes: Array.from({ length: 41 }, (_, id) => ({ id: `${id}` })) }],
  ])('leaves a drawing past its limit to the text: %s', (_, value) => {
    const reading = read(value);
    expect(reading.visual).not.toBeNull();
    expect(reading.drawable).toBe(false);
  });

  it('takes the page of a visual that the model draws itself, and says when it is all there', () => {
    const head = JSON.stringify({ v: 1, kind: 'html', title: 'Gears', summary: 'They turn.' });
    const page = '<svg></svg>\n<script>const a = { b: 1 };</script>';
    expect(readVisual(`${head}\n${page}\n`)).toEqual({
      visual: null,
      whole: true,
      drawable: false,
      title: 'Gears',
      summary: 'They turn.',
      html: page,
    });
    expect(readVisual(`${head}\n<button>Turn</button> Turns: 0`).whole).toBe(true);
    for (const cut of [
      '<script>const a',
      '<script>if (a > 1',
      '<style>p{}',
      '<p class="a',
      '<p>A</',
    ])
      expect(readVisual(`${head}\n<svg></svg>\n${cut}`).whole).toBe(false);
    expect(readVisual(head)).toMatchObject({ html: '', whole: false, title: 'Gears' });
    expect(readVisual(head.replace('"v":1', '"v":2') + page)).not.toHaveProperty('html');
  });

  it('does not read a block that is far too long', () => {
    expect(readVisual(`{"kind":"line","title":"${'a'.repeat(VISUAL_LIMITS.source)}"}`)).toEqual({
      visual: null,
      whole: true,
      drawable: false,
    });
  });

  it('keeps the title and the sentence of a page that is far too long', () => {
    const head = JSON.stringify({ v: 1, kind: 'html', title: 'Gears', summary: 'They turn.' });
    expect(readVisual(`${head}\n<p>${'a'.repeat(VISUAL_LIMITS.source)}</p>`)).toEqual({
      visual: null,
      whole: true,
      drawable: false,
      title: 'Gears',
      summary: 'They turn.',
    });
  });

  it('keeps a calculator with a formula it cannot read out of the drawing', () => {
    const calculator = {
      kind: 'calculator',
      inputs: [{ id: 'a', label: 'A', min: 0, max: 10, value: 50 }],
      outputs: [{ label: 'Twice', formula: 'a * 2' }],
    };
    expect(read(calculator)).toMatchObject({
      drawable: true,
      visual: { inputs: [{ value: 10, step: 0.1 }] },
    });
    const start = { ...calculator.inputs[0], value: '[PHONE_1]' };
    expect(read({ ...calculator, inputs: [start] }).drawable).toBe(false);
    expect(read({ ...calculator, outputs: [{ label: 'Bad', formula: 'fetch(a)' }] }).drawable).toBe(
      false,
    );
  });

  it.each(['', 'hello', '[1]', '"text"', 'null'])('finds nothing in %j', (text) => {
    expect(readVisual(text)).toMatchObject({ visual: null, drawable: false });
  });
});
