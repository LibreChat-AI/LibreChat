import type { Agents, ToolInputField, ToolInputQuestion } from 'librechat-data-provider';
import type { ReviewValue } from './inputs';
import { createInputBlocks, declineInputs, readInputs } from './inputs';

const base = { name: 'field', label: 'Field' };
const form = (...fields: ToolInputField[]): ToolInputQuestion => ({
  key: 'q',
  kind: 'form',
  message: 'Tell me more.',
  fields,
});
const payload = (...questions: ToolInputQuestion[]): Agents.ToolInputInterruptPayload => ({
  type: 'tool_input',
  id: 'batch',
  requests: [
    {
      tool_call_id: 'call',
      name: 'book',
      arguments: {},
      round: 1,
      request: { server: 'travel', questions },
    },
  ],
});
const control = (field: ToolInputField) =>
  createInputBlocks(payload(form(field)))?.find((block) => block.type === 'input');
const read = (field: ToolInputField, value: ReviewValue) =>
  readInputs(payload(form(field)), { input_0_0_0: { value } });
const options = [
  { value: 'in', label: 'Inside' },
  { value: 'out', label: 'Terrace' },
];
const text = (more: object = {}): ToolInputField => ({ ...base, kind: 'text', ...more });
const number = (more: object = {}): ToolInputField => ({ ...base, kind: 'number', ...more });
const several = (more: object = {}): ToolInputField => ({
  ...base,
  kind: 'multiselect',
  options,
  ...more,
});

describe('createInputBlocks', () => {
  it.each<[string, ToolInputField, object]>([
    ['text', text(), { type: 'plain_text_input', max_length: 3000 }],
    [
      'text with limits',
      text({ minLength: 2, maxLength: 80, default: 'Ada' }),
      { type: 'plain_text_input', min_length: 2, max_length: 80, initial_value: 'Ada' },
    ],
    ['an email address', text({ format: 'email' }), { type: 'plain_text_input' }],
    [
      'a date',
      text({ format: 'date', default: '2027-01-08' }),
      { type: 'datepicker', initial_date: '2027-01-08' },
    ],
    [
      'a time',
      text({ format: 'date-time', default: '2027-01-08T15:00:30Z' }),
      { type: 'datetimepicker', initial_date_time: 1799420430 },
    ],
    [
      'a whole number',
      number({ integer: true, min: 1, max: 12, default: 4 }),
      {
        type: 'number_input',
        is_decimal_allowed: false,
        min_value: '1',
        max_value: '12',
        initial_value: '4',
      },
    ],
    [
      'yes or no',
      { ...base, kind: 'boolean', default: false },
      { type: 'radio_buttons', initial_option: { value: '1', text: { text: 'No' } } },
    ],
    [
      'a choice',
      { ...base, kind: 'select', options, default: 'out' },
      { type: 'static_select', initial_option: { value: '1', text: { text: 'Terrace' } } },
    ],
    [
      'several choices',
      several({ maxItems: 2, default: ['in'] }),
      { type: 'multi_static_select', max_selected_items: 2, initial_options: [{ value: '0' }] },
    ],
  ])('shows %s', (_, field, element) => {
    expect(control(field)).toMatchObject({
      block_id: 'input_0_0_0',
      label: { text: 'Field' },
      optional: true,
      element,
    });
  });

  it('names who asks, marks what is required and says what a field expects', () => {
    const field = number({ required: true, description: 'With children.', min: 1, max: 12 });
    expect(createInputBlocks(payload(form(field)))).toMatchObject([
      { type: 'header', text: { type: 'plain_text', text: 'travel is asking' } },
      { type: 'section', text: { type: 'plain_text', text: 'Tell me more.' } },
      { optional: false, hint: { text: 'With children. Enter a number from 1 to 12.' } },
      { type: 'context', elements: [{ text: expect.stringContaining('go to travel.') }] },
    ]);
  });

  it('names the subagent whose tool asks, where the heading has room for it', () => {
    const heading = (agent: string) =>
      createInputBlocks(payload(form(number())), agent)?.find(({ type }) => type === 'header');
    expect(heading('Planner')).toMatchObject({ text: { text: 'Planner: travel is asking' } });
    expect(heading('a'.repeat(140))).toMatchObject({ text: { text: 'travel is asking' } });
  });

  it('offers "No answer" for an optional yes or no, chosen where nothing is suggested', () => {
    const choices = (...labels: string[]) => labels.map((label) => ({ text: { text: label } }));
    const choice: ToolInputField = { ...base, kind: 'boolean' };
    const optional = choices('Yes', 'No', 'No answer');
    expect(control(choice)).toMatchObject({
      element: { options: optional, initial_option: { text: { text: 'No answer' } } },
    });
    expect(control({ ...choice, default: true })).toMatchObject({
      element: { options: optional, initial_option: { text: { text: 'Yes' } } },
    });
    const required = control({ ...choice, required: true });
    expect(required).toMatchObject({ element: { options: choices('Yes', 'No') } });
    expect(required).not.toHaveProperty('element.initial_option');
  });

  it('leaves out a suggestion the field itself would refuse', () => {
    const shown = control(text({ format: 'date', default: 'tomorrow' }));
    expect(shown).toMatchObject({ element: { type: 'datepicker' } });
    expect(shown).not.toHaveProperty('element.initial_date');
  });

  const link: ToolInputQuestion = {
    key: 'l',
    kind: 'link',
    message: 'Pay',
    url: 'https://a.example',
  };
  const many = Array.from({ length: 101 }, (_, index) => ({
    value: `${index}`,
    label: `${index}`,
  }));
  it.each<[string, ToolInputQuestion[]]>([
    ['a link', [link]],
    ['a link beside a form', [form(text()), link]],
    ['more than 100 options', [form({ ...base, kind: 'select', options: many })]],
    ['no options', [form({ ...base, kind: 'select', options: [] })]],
    ['a long option', [form(several({ options: [{ value: 'a', label: 'a'.repeat(76) }] }))]],
    ['a long message', [{ key: 'q', kind: 'form', message: 'a'.repeat(3001), fields: [text()] }]],
    ['a long description', [form(text({ description: 'a'.repeat(2001) }))]],
    ['a long suggestion', [form(text({ default: 'a'.repeat(3001) }))]],
    ['a text that has to be long', [form(text({ minLength: 3001 }))]],
  ])('leaves %s to the page', (_, questions) => {
    expect(createInputBlocks(payload(...questions))).toBeNull();
  });
});

describe('readInputs', () => {
  it.each<[string, ToolInputField, ReviewValue, unknown]>([
    ['text', text(), { value: 'Ada' }, 'Ada'],
    ['a number', number(), { value: ' 0.5 ' }, 0.5],
    ['a date', text({ format: 'date' }), { selected_date: '2027-01-08' }, '2027-01-08'],
    [
      'a time',
      text({ format: 'date-time' }),
      { selected_date_time: 1799420400 },
      '2027-01-08T15:00:00.000Z',
    ],
    [
      'a time nobody changed',
      text({ format: 'date-time', default: '2027-01-08T16:00:30+01:00' }),
      { selected_date_time: 1799420400 },
      '2027-01-08T16:00:30+01:00',
    ],
    ['yes', { ...base, kind: 'boolean' }, { selected_option: { value: '0' } }, true],
    ['no', { ...base, kind: 'boolean' }, { selected_option: { value: '1' } }, false],
    ['a choice', { ...base, kind: 'select', options }, { selected_option: { value: '1' } }, 'out'],
    [
      'several choices',
      several(),
      { selected_options: [{ value: '0' }, { value: '1' }] },
      ['in', 'out'],
    ],
  ])('reads %s', (_, field, entry, value) => {
    expect(read(field, entry)).toEqual({
      inputs: { call: { replies: { q: { action: 'accept', content: { field: value } } } } },
    });
  });

  it.each<[string, ToolInputField, ReviewValue]>([
    ['text', text(), { value: '' }],
    ['a number', number(), { value: ' ' }],
    ['a time', text({ format: 'date-time' }), {}],
    ['yes or no', { ...base, kind: 'boolean' }, {}],
    ['a choice', { ...base, kind: 'select', options }, {}],
    ['several choices', several(), { selected_options: [] }],
  ])('sends nothing for %s left empty, unless it is required', (_, field, entry) => {
    expect(read(field, entry)).toEqual({
      inputs: { call: { replies: { q: { action: 'accept', content: {} } } } },
    });
    expect(read({ ...field, required: true }, entry)).toEqual({
      errors: { input_0_0_0: 'This field is required.' },
    });
  });

  it('leaves the field out for "No answer", and refuses it where one is required', () => {
    const entry = { selected_option: { value: '2' } };
    for (const suggested of [undefined, true, false]) {
      /** Strict: a field that is there without a value would not count as left out. */
      expect(read({ ...base, kind: 'boolean', default: suggested }, entry)).toStrictEqual({
        inputs: { call: { replies: { q: { action: 'accept', content: {} } } } },
      });
    }
    expect(read({ ...base, kind: 'boolean', required: true }, entry)).toEqual({
      errors: { input_0_0_0: 'Choose one of the options.' },
    });
  });

  it.each<[string, ToolInputField, ReviewValue]>([
    ['Enter an email address.', text({ format: 'email' }), { value: 'ada' }],
    [
      'Enter a full address, such as https://example.com.',
      text({ format: 'uri' }),
      { value: 'example' },
    ],
    ['Enter from 2 to 3 characters.', text({ minLength: 2, maxLength: 3 }), { value: 'a' }],
    ['Enter a number.', number(), { value: 'four' }],
    ['Enter a whole number.', number({ integer: true }), { value: '1.5' }],
    ['Enter a number from 1.', number({ min: 1 }), { value: '0' }],
    [
      'Choose at most 1 options.',
      several({ maxItems: 1 }),
      { selected_options: [{ value: '0' }, { value: '1' }] },
    ],
    [
      'Choose one of the options.',
      { ...base, kind: 'select', options },
      { selected_option: { value: '7' } },
    ],
    ['Choose one of the options.', several(), { selected_options: [{ value: 'x' }] }],
    [
      'Choose one of the options.',
      { ...base, kind: 'boolean' },
      { selected_option: { value: '3' } },
    ],
  ])('says "%s"', (sentence, field, entry) => {
    expect(read(field, entry)).toEqual({ errors: { input_0_0_0: sentence } });
  });

  it('keeps the answers to several calls and questions apart and reports all errors at once', () => {
    const asked = payload(form(text()), { ...form(text()), key: 'r' });
    asked.requests.push({ ...asked.requests[0], tool_call_id: '__proto__' });
    const values = Object.fromEntries(
      ['0_0', '0_1', '1_0', '1_1'].map((at) => [`input_${at}_0`, { value: { value: at } }]),
    );
    const accept = (value: string) => ({ action: 'accept', content: { field: value } });
    const result = readInputs(asked, values);
    if ('errors' in result) throw new Error('Expected answers');
    expect(Object.entries(result.inputs)).toEqual([
      ['call', { replies: { q: accept('0_0'), r: accept('0_1') } }],
      ['__proto__', { replies: { q: accept('1_0'), r: accept('1_1') } }],
    ]);
    const required = payload(form(text({ required: true }), number({ name: 'n', required: true })));
    expect(readInputs(required, {})).toEqual({
      errors: { input_0_0_0: expect.any(String), input_0_0_1: expect.any(String) },
    });
  });
});

it('declines every question of every call', () => {
  const asked = payload(form(text()), { ...form(text()), key: 'r' });
  asked.requests.push({ ...asked.requests[0], tool_call_id: 'other' });
  const replies = { q: { action: 'decline' }, r: { action: 'decline' } };
  expect(declineInputs(asked)).toEqual({ call: { replies }, other: { replies } });
});
