import type { ToolProgress } from '../progress';
import { describeProgress } from '../progress';

const localize = (_key: string, values: Record<string, string>) => `${values[0]} of ${values[1]}`;
const describeIt = (progress: ToolProgress | null) => describeProgress(progress, localize, 'en');

describe('describeProgress', () => {
  it.each<[string, ToolProgress | null, string]>([
    ['steps and text', { progress: 5, total: 12, message: 'Reading' }, '5 of 12 · Reading'],
    ['steps alone', { progress: 5, total: 12 }, '5 of 12'],
    ['text alone', { progress: 5, message: 'Reading' }, 'Reading'],
    ['a bare number', { progress: 5 }, ''],
    ['nothing yet', null, ''],
    ['the start', { progress: 0, total: 3 }, '0 of 3'],
    ['more than the total', { progress: 9, total: 3 }, '3 of 3'],
    ['a fraction of one', { progress: 0.25, total: 1 }, '25%'],
    ['a percentage', { progress: 40, total: 100 }, '40%'],
    ['sizes', { progress: 1_000_000, total: 4_000_000 }, '25%'],
    ['a total of nothing', { progress: 0, total: 0 }, ''],
    ['less than nothing', { progress: -1, total: 5, message: 'Reading' }, 'Reading'],
  ])('says %s', (_name, progress, text) => {
    expect(describeIt(progress)).toBe(text);
  });
});
