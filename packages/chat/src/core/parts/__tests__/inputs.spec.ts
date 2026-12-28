import type { Agents, ToolInputField } from 'librechat-data-provider';
import { describePage, isDeclined, readField, readForm, startField, wasVisited } from '../inputs';

const base = { name: 'field', label: 'Field' };

describe('the fields of a tool question', () => {
  it('start with what the tool suggested', () => {
    const options = [{ value: 'a', label: 'A' }];
    const fields: [ToolInputField, unknown][] = [
      [{ ...base, kind: 'text' }, ''],
      [{ ...base, kind: 'text', default: 'Lunch' }, 'Lunch'],
      [{ ...base, kind: 'number', default: 0 }, '0'],
      [{ ...base, kind: 'boolean' }, false],
      [{ ...base, kind: 'boolean', default: true }, true],
      [{ ...base, kind: 'select', options, default: 'a' }, 'a'],
      [{ ...base, kind: 'multiselect', options }, []],
    ];
    for (const [field, start] of fields) expect(startField(field)).toEqual(start);
  });

  it('send a time as the moment the reader meant', () => {
    const field: ToolInputField = {
      ...base,
      kind: 'text',
      format: 'date-time',
      default: '2026-06-01T12:30:00Z',
    };
    const shown = startField(field);
    expect(shown).toMatch(/^2026-0\d-\d\dT\d\d:\d\d$/);
    expect(readField(field, shown)).toBe('2026-06-01T12:30:00.000Z');
  });

  it('send values of the right kind, and none for a field left empty', () => {
    const fields: ToolInputField[] = [
      { name: 'title', label: 'Title', kind: 'text', required: true },
      { name: 'length', label: 'Length', kind: 'number' },
      { name: 'note', label: 'Note', kind: 'text' },
      { name: 'invite', label: 'Invite', kind: 'boolean' },
    ];
    const question = { key: 'event', kind: 'form' as const, message: '', fields };
    expect(readForm(question, { title: 'Lunch', length: '45' })).toEqual({
      reply: { action: 'accept', content: { title: 'Lunch', length: 45, invite: false } },
    });
    expect(readForm(question, { length: 'many' })).toEqual({
      issues: { title: 'required', length: 'number' },
    });
  });
});

describe('the pages of a tool question', () => {
  it('say when their address is written in letters that can look like others', () => {
    expect(describePage('https://pay.example/a')).toEqual({ host: 'pay.example', foreign: false });
    expect(describePage('https://pаy.example/a')).toEqual({
      host: 'xn--py-7kc.example',
      foreign: true,
    });
  });

  it('are known as visited once the reader was done there', () => {
    const url = 'https://pay.example/a';
    const record = (action?: 'accept' | 'decline'): Agents.ToolInputRecord => ({
      actionId: 'one',
      form: { server: 'pay', questions: [{ key: 'pay', kind: 'link', message: '', url }] },
      ...(action && { answer: { replies: { pay: { action } } } }),
    });
    expect(wasVisited([record()], url)).toBe(false);
    expect(wasVisited([record('decline')], url)).toBe(false);
    expect(wasVisited([record('accept')], url)).toBe(true);
    expect(wasVisited([record('accept')], 'https://pay.example/b')).toBe(false);
    expect([record(), record('accept'), record('decline')].map(isDeclined)).toEqual([
      false,
      false,
      true,
    ]);
  });
});
