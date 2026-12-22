import type { Row } from '../types';
import { colorColumns, detectChart, getColumnNames, getNumericColumns } from '../detect';

const make = (count: number, row: (i: number) => Row): Row[] =>
  Array.from({ length: count }, (_, i) => row(i));

describe('detectChart', () => {
  it('finds nothing to draw without rows or without numbers', () => {
    expect(detectChart([])).toBeNull();
    expect(
      detectChart([
        { first: 'Alice', last: 'Smith' },
        { first: 'Bob', last: 'Jones' },
      ]),
    ).toBeNull();
  });

  it('draws one named number as a doughnut, up to eight rows', () => {
    const chart = detectChart(make(5, (i) => ({ category: `cat-${i}`, value: i * 10 })));
    expect(chart?.chartType).toBe('doughnut');
    expect(chart?.xAxis).toBe('category');
    expect(chart?.yAxis.map((y) => y.column)).toEqual(['value']);
    expect(detectChart([{ name: 'a', count: 10 }])?.chartType).toBe('doughnut');
  });

  it('draws one named number as bars beyond that', () => {
    const chart = detectChart(make(12, (i) => ({ category: `cat-${i}`, value: i * 10 })));
    expect(chart?.chartType).toBe('bar');
    expect(chart?.xAxis).toBe('category');
  });

  it('draws several named numbers as bars', () => {
    const chart = detectChart(
      make(5, (i) => ({ name: `item-${i}`, sales: i * 100, revenue: i * 200 })),
    );
    expect(chart?.chartType).toBe('bar');
    expect(chart?.yAxis).toHaveLength(2);
  });

  it('draws up to three numbers by day as areas and more as lines', () => {
    const area = detectChart(make(5, (i) => ({ date: `2026-01-0${i + 1}`, count: i * 10 })));
    expect(area?.chartType).toBe('area');
    expect(area?.xAxis).toBe('date');
    const line = detectChart(
      make(5, (i) => ({ date: `2026-01-0${i + 1}`, a: i, b: i * 2, c: i * 3, d: i * 4 })),
    );
    expect(line?.chartType).toBe('line');
  });

  it('draws two numbers alone as points', () => {
    const chart = detectChart(make(5, (i) => ({ x: i, y: i * i })));
    expect(chart?.chartType).toBe('scatter');
    expect(chart?.xAxis).toBe('x');
    expect(chart?.yAxis[0].column).toBe('y');
  });

  it.each(['  ', 'Infinity'])('does not take %j for a number', (label) => {
    const chart = detectChart([
      { label, count: 10 },
      { label, count: 20 },
    ]);
    expect(chart?.chartType).toBe('doughnut');
    expect(chart?.xAxis).toBe('label');
  });

  it('does not throw on object cells that shadow toString and valueOf', () => {
    const chart = detectChart([
      { label: { toString: 'x', valueOf: 'y' }, count: 10 },
      { label: { toString: 'z' }, count: 20 },
    ]);
    expect(chart?.chartType).toBe('doughnut');
    expect(chart?.xAxis).toBe('label');
  });

  it('does not throw on object cells without a prototype', () => {
    const cell = () => Object.assign(Object.create(null), { a: 1 });
    expect(() =>
      detectChart([
        { meta: cell(), n: 5 },
        { meta: cell(), n: 6 },
      ]),
    ).not.toThrow();
  });
});

describe('columns', () => {
  it('are those of the first row', () => {
    expect(getColumnNames([])).toEqual([]);
    expect(getColumnNames([{ id: 1, name: 'Alice' }, { id: 2 }])).toEqual(['id', 'name']);
  });

  it('are numeric when every value is a number or reads as one', () => {
    expect(
      getNumericColumns([
        { name: 'Alice', age: 30, score: '95', meta: { a: 1 } },
        { name: 'Bob', age: 25, score: '88', meta: { b: 2 } },
      ]),
    ).toEqual(['age', 'score']);
    expect(getNumericColumns([{ mixed: 1 }, { mixed: 'x' }])).toEqual([]);
    expect(getNumericColumns([])).toEqual([]);
  });

  it('take the colors in order and start over', () => {
    const colors = colorColumns(Array.from({ length: 9 }, (_, i) => `c${i}`));
    expect(new Set(colors.slice(0, 8).map((c) => c.color)).size).toBe(8);
    expect(colors[8].color).toBe(colors[0].color);
  });
});
