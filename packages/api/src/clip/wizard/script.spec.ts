import { PERSIAN_SCRIPT } from './script.fixture';
import {
  estimateScriptSec,
  planScript,
  scriptKept,
  scriptLang,
  scriptWords,
  splitScript,
} from './script';

describe('script helpers', () => {
  it('normalizes ZWNJ, digits and Arabic letter variants when comparing words', () => {
    expect(scriptWords('می‌شود ۱۲ دقیقه كتاب')).toEqual(['میشود', '12', 'دقیقه', 'کتاب']);
  });

  it('estimates the spoken length from the word count', () => {
    expect(scriptLang(PERSIAN_SCRIPT)).toBe('fa');
    expect(estimateScriptSec(PERSIAN_SCRIPT)).toBeGreaterThan(180);
    expect(estimateScriptSec('one two three four five', 'en')).toBe(2);
  });

  it('splits at paragraph ends into parts that fit and hold every word', () => {
    const parts = splitScript(PERSIAN_SCRIPT, 90);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(estimateScriptSec(part)).toBeLessThanOrEqual(90);
    }
    expect(scriptWords(parts.join('\n'))).toEqual(scriptWords(PERSIAN_SCRIPT));
  });

  it('splits a single huge paragraph at sentence ends', () => {
    const paragraph = Array.from(
      { length: 40 },
      (_, i) => `This is sentence number ${i} here.`,
    ).join(' ');
    const parts = splitScript(paragraph, 20, 'en');
    expect(parts.length).toBeGreaterThan(1);
    expect(scriptWords(parts.join(' '))).toEqual(scriptWords(paragraph));
  });

  it('plans a short script whole, an over-limit one as limits, then a chosen part', () => {
    expect(planScript('Short script about solar power today.', 90)).toMatchObject({ ok: true });
    const over = planScript(PERSIAN_SCRIPT, 90);
    expect(over).toMatchObject({ ok: false, reason: 'too_long' });
    const parts = over.ok === false && over.reason === 'too_long' ? over.limits.parts : 0;
    expect(planScript(PERSIAN_SCRIPT, 90, 2)).toMatchObject({
      ok: true,
      part: { index: 2, of: parts },
    });
    expect(planScript(PERSIAN_SCRIPT, 90, parts + 1)).toEqual({ ok: false, reason: 'bad_part' });
    expect(planScript('Short script about solar power today.', 90, 2)).toEqual({
      ok: false,
      reason: 'bad_part',
    });
  });

  it('measures how much of the script the narration keeps', () => {
    expect(scriptKept(PERSIAN_SCRIPT, PERSIAN_SCRIPT)).toBe(1);
    expect(scriptKept('alpha beta gamma delta', 'alpha beta')).toBe(0.5);
  });
});
