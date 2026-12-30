import type { ToolInputField, ToolInputForm } from './input';
import { TOOL_INPUT_MAX_TEXT, checkToolInputField, readToolInputAnswer } from './input';

const base = { name: 'field', label: 'Field' };

describe('checkToolInputField', () => {
  const text = (more: object = {}): ToolInputField => ({ ...base, kind: 'text', ...more });
  const number = (more: object = {}): ToolInputField => ({ ...base, kind: 'number', ...more });
  const options = ['a', 'b', 'c'].map((value) => ({ value, label: value }));
  const several = (more: object = {}): ToolInputField => ({
    ...base,
    kind: 'multiselect',
    options,
    ...more,
  });

  it.each<[string, ToolInputField, unknown, string | undefined]>([
    ['an empty optional field', text(), '', undefined],
    ['an empty required field', text({ required: true }), '', 'required'],
    ['no choice where one is required', several({ required: true }), [], 'required'],
    ['an unchecked required box', { ...base, kind: 'boolean', required: true }, false, undefined],
    ['a text that is too short', text({ minLength: 3 }), 'ab', 'length'],
    ['a text that is too long', text({ maxLength: 3 }), 'abcd', 'length'],
    ['a text over our own limit', text(), 'a'.repeat(TOOL_INPUT_MAX_TEXT + 1), 'length'],
    ['a number for a text', text(), 5, 'length'],
    ['an address without @', text({ format: 'email' }), 'person', 'email'],
    ['an e-mail address', text({ format: 'email' }), 'person@example.com', undefined],
    ['half an address', text({ format: 'uri' }), 'example', 'uri'],
    ['a full address', text({ format: 'uri' }), 'https://example.com', undefined],
    ['a day that does not exist', text({ format: 'date' }), '2026-02-30', 'date'],
    ['a day', text({ format: 'date' }), '2026-02-28', undefined],
    ['a time without a zone', text({ format: 'date-time' }), '2026-02-28T10:00:00', 'date'],
    ['an impossible clock time', text({ format: 'date-time' }), '2026-12-28T99:99:99Z', 'date'],
    ['an hour past 23', text({ format: 'date-time' }), '2026-12-28T24:00:00Z', 'date'],
    ['an impossible offset', text({ format: 'date-time' }), '2026-12-28T10:00:00+99:99', 'date'],
    ['an offset hour past 23', text({ format: 'date-time' }), '2026-12-28T10:00:00-24:00', 'date'],
    [
      'an offset minute past 59',
      text({ format: 'date-time' }),
      '2026-12-28T10:00:00+05:60',
      'date',
    ],
    [
      'a time with a valid offset',
      text({ format: 'date-time' }),
      '2026-02-28T23:59:59+05:30',
      undefined,
    ],
    ['a time', text({ format: 'date-time' }), '2026-02-28T10:00:00.000Z', undefined],
    ['a text for a number', number(), '5', 'number'],
    ['no number at all', number(), Number.NaN, 'number'],
    ['part of a whole number', number({ integer: true }), 1.5, 'integer'],
    ['a number below its range', number({ min: 5 }), 4, 'range'],
    ['a number above its range', number({ max: 5 }), 6, 'range'],
    ['a number at the end of its range', number({ min: 5, max: 5 }), 5, undefined],
    ['an unknown choice', { ...base, kind: 'select', options }, 'd', 'option'],
    ['a known choice', { ...base, kind: 'select', options }, 'a', undefined],
    ['an unknown choice among several', several(), ['a', 'd'], 'option'],
    ['the same choice twice', several(), ['a', 'a'], 'option'],
    ['too few choices', several({ minItems: 2 }), ['a'], 'count'],
    ['too many choices', several({ maxItems: 1 }), ['a', 'b'], 'count'],
  ])('checks %s', (_name, field, value, issue) => {
    expect(checkToolInputField(field, value)).toBe(issue);
  });
});

describe('readToolInputAnswer', () => {
  const form: ToolInputForm = {
    server: 'calendar',
    questions: [
      {
        key: 'event',
        kind: 'form',
        message: 'Which event?',
        fields: [
          { name: 'title', label: 'Title', kind: 'text', required: true },
          { name: 'length', label: 'Length', kind: 'number' },
        ],
      },
      { key: 'pay', kind: 'link', message: 'Please pay', url: 'https://pay.example' },
    ],
  };
  const event = { action: 'accept', content: { title: 'Lunch' } };
  const pay = { action: 'accept' };

  it('keeps valid replies and takes out what was left empty', () => {
    const content = { title: 'Lunch', length: null };
    expect(
      readToolInputAnswer(form, { replies: { event: { action: 'accept', content }, pay } }),
    ).toEqual({ replies: { event, pay } });
  });

  it('keeps nothing of a declined form, and no content for a page', () => {
    expect(
      readToolInputAnswer(form, {
        replies: {
          event: { action: 'decline', content: { title: 'Lunch' } },
          pay: { action: 'accept', content: { card: '4111' } },
        },
      }),
    ).toEqual({ replies: { event: { action: 'decline' }, pay: { action: 'accept' } } });
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a text', 'yes'],
    ['a missing reply', { replies: { event } }],
    ['an unknown question', { replies: { event, pay, more: pay } }],
    ['an unknown action', { replies: { event, pay: { action: 'cancel' } } }],
    ['a missing field', { replies: { event: { action: 'accept', content: {} }, pay } }],
    [
      'an unknown field',
      { replies: { event: { action: 'accept', content: { title: 'a', admin: true } }, pay } },
    ],
    ['an inherited key', { replies: Object.create({ event, pay }) }],
  ])('refuses %s', (_name, answer) => {
    expect(readToolInputAnswer(form, answer)).toBeUndefined();
  });
});
