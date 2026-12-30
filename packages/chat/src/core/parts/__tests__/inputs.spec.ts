import type { Agents, ToolInputField, ToolInputForm } from 'librechat-data-provider';
import {
  describePage,
  isDeclined,
  readAnswer,
  readField,
  readForm,
  startField,
  wasVisited,
} from '../inputs';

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
    const field: ToolInputField = { ...base, kind: 'text', format: 'date-time' };
    const moment = new Date(2026, 5, 1, 12, 30).toISOString();
    expect(readField(field, '2026-06-01T12:30')).toBe(moment);
    expect(startField({ ...field, default: moment })).toBe('2026-06-01T12:30');
  });

  it('send a suggested time back unchanged, unless the reader changes it', () => {
    const suggested = ['2026-06-01T12:30:45.123Z', '2026-06-01T12:30:45+02:00'];
    for (const start of suggested) {
      const field: ToolInputField = {
        ...base,
        kind: 'text',
        format: 'date-time',
        default: start,
      };
      const shown = String(startField(field));
      expect(shown).toMatch(/^2026-0\d-\d\dT\d\d:\d\d:45$/);
      expect(readField(field, shown)).toBe(start);
      expect(readField(field, '2026-07-01T08:15')).toBe(new Date(2026, 6, 1, 8, 15).toISOString());
    }
  });

  it('complete a suggested time that names no zone', () => {
    const field: ToolInputField = {
      ...base,
      kind: 'text',
      format: 'date-time',
      default: '2026-06-01T12:30',
    };
    expect(readField(field, startField(field))).toBe(new Date(2026, 5, 1, 12, 30).toISOString());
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

  it('treat spaces in a number field as empty instead of zero', () => {
    const optional: ToolInputField = { name: 'limit', label: 'Limit', kind: 'number' };
    const required: ToolInputField = { ...optional, required: true };
    const question = { key: 'q', kind: 'form' as const, message: '', fields: [optional] };
    expect(readField(optional, '   ')).toBeUndefined();
    expect(readForm(question, { limit: '   ' })).toEqual({
      reply: { action: 'accept', content: {} },
    });
    expect(readForm({ ...question, fields: [required] }, { limit: ' \t ' })).toEqual({
      issues: { limit: 'required' },
    });
  });

  it('reject impossible clock times and offsets like the server does', () => {
    const when: ToolInputField = { name: 'when', label: 'When', kind: 'text', format: 'date-time' };
    const question = { key: 'q', kind: 'form' as const, message: '', fields: [when] };
    for (const bad of ['2026-12-28T99:99:99+99:99', '2026-12-28T24:00:00Z', '2026-02-30T12:00']) {
      expect(readForm(question, { when: bad })).toEqual({ issues: { when: 'date' } });
    }
  });

  it('ignore inherited prototype properties on field names and question keys', () => {
    const question = {
      key: 'toString',
      kind: 'form' as const,
      message: 'Details',
      fields: [
        { name: 'toString', label: 'Label', kind: 'text' as const, default: 'ok' },
        { name: 'constructor', label: 'Count', kind: 'number' as const, default: 5 },
      ],
    };
    expect(readForm(question, {})).toEqual({
      reply: { action: 'accept', content: { toString: 'ok', constructor: 5 } },
    });

    const form: ToolInputForm = {
      server: 'demo',
      questions: [{ key: 'q1', kind: 'form', message: 'One', fields: [] }, question],
    };
    expect(readAnswer(form, { q1: { action: 'accept', content: {} } })).toBeUndefined();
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
