import { inputRequired } from '@modelcontextprotocol/server';
import type { InputRequiredResult } from '@modelcontextprotocol/client';
import {
  followState,
  toAnswerParams,
  toInputRequired,
  toQuestionError,
  MCPQuestionError,
  getBackgroundAdvice,
  MCPQuestionRefusedError,
} from './questions';

const read = (result: unknown) => toQuestionError(result as InputRequiredResult, 'forms', 'book');

const form = (properties: object, required?: string[]) => ({
  resultType: 'input_required',
  inputRequests: {
    ask: {
      method: 'elicitation/create',
      params: { message: 'Please', requestedSchema: { type: 'object', properties, required } },
    },
  },
});
const link = (url: string) => ({
  resultType: 'input_required',
  inputRequests: {
    ask: {
      method: 'elicitation/create',
      params: { mode: 'url', message: 'Please', url, elicitationId: 'one' },
    },
  },
});

function getFields(properties: object, required?: string[]) {
  const error = read(form(properties, required));
  if (!(error instanceof MCPQuestionError)) throw error;
  const [question] = error.form.questions;
  return question.kind === 'form' ? JSON.parse(JSON.stringify(question.fields)) : undefined;
}

describe('toQuestionError', () => {
  it('reads every kind of field a server may ask for', () => {
    const options = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'b' },
    ];
    expect(
      getFields(
        {
          title: { type: 'string', title: 'Title', minLength: 1, maxLength: 9, default: 'x' },
          mail: { type: 'string', format: 'email', description: 'Work address' },
          odd: { type: 'string', format: 'hostname' },
          size: { type: 'integer', minimum: 0, maximum: 9 },
          price: { type: 'number', default: 1.5 },
          sure: { type: 'boolean', default: true },
          plain: { type: 'string', enum: ['a', 'b'], enumNames: ['A'], default: 'z' },
          titled: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b' }] },
          several: {
            type: 'array',
            minItems: 1,
            items: { anyOf: [{ const: 'a', title: 'A' }, { const: 'b' }] },
            default: ['b', 'z'],
          },
        },
        ['title'],
      ),
    ).toEqual([
      {
        name: 'title',
        label: 'Title',
        kind: 'text',
        required: true,
        minLength: 1,
        maxLength: 9,
        default: 'x',
      },
      { name: 'mail', label: 'mail', kind: 'text', format: 'email', description: 'Work address' },
      { name: 'odd', label: 'odd', kind: 'text' },
      { name: 'size', label: 'size', kind: 'number', integer: true, min: 0, max: 9 },
      { name: 'price', label: 'price', kind: 'number', default: 1.5 },
      { name: 'sure', label: 'sure', kind: 'boolean', default: true },
      { name: 'plain', label: 'plain', kind: 'select', options },
      { name: 'titled', label: 'titled', kind: 'select', options },
      {
        name: 'several',
        label: 'several',
        kind: 'multiselect',
        options,
        minItems: 1,
        default: ['b'],
      },
    ]);
  });

  it.each<[string, unknown]>([
    ['a nested object', form({ a: { type: 'object' } })],
    ['a field without a type', form({ a: {} })],
    ['a choice without options', form({ a: { type: 'string', enum: [] } })],
    ['the same option twice', form({ a: { type: 'string', enum: ['a', 'a'] } })],
    ['a very long message', form({ a: { type: 'string', description: 'a'.repeat(100_000) } })],
    ['a page without encryption', link('http://pay.example')],
    ['a script as a page', link('javascript:alert(1)')],
    ['a page with a password in its address', link('https://user:secret@pay.example')],
    ['no address', link('pay')],
    [
      'something for the model to write',
      { inputRequests: { ask: { method: 'sampling/createMessage', params: {} } } },
    ],
    ['very much state', { requestState: 'a'.repeat(10_000_000) }],
  ])('refuses %s', (_name, result) => {
    const error = read(result);
    expect(error).toBeInstanceOf(MCPQuestionRefusedError);
    expect(toInputRequired(error)).toBeUndefined();
  });

  it('keeps the state apart from what is shown', () => {
    const error = read({ ...link('https://pay.example/a'), requestState: 'opaque' });
    expect(toInputRequired(error)).toEqual({
      request: {
        server: 'forms',
        questions: [{ key: 'ask', kind: 'link', message: 'Please', url: 'https://pay.example/a' }],
      },
      state: 'opaque',
    });
    expect(error.message).not.toContain('opaque');
  });

  it('tells a call in the background apart from a run that nobody can answer', () => {
    const error = read({ ...link('https://pay.example/a'), requestState: 'opaque' });
    const advice = getBackgroundAdvice(error);
    expect(error.message).toContain('nobody can answer in this run');
    expect(advice).toContain('call it again without `run_in_background`');
    expect(advice).not.toContain('in this run');
    expect(advice).not.toContain('opaque');
    for (const text of [error.message, advice]) expect(text).toContain('"Please"');
    expect(getBackgroundAdvice(new Error('refused'))).toBeUndefined();
    expect(getBackgroundAdvice(read({ requestState: 'a'.repeat(10_000_000) }))).toBeUndefined();
  });
});

describe('toAnswerParams', () => {
  it('sends the state back as it is, and none where the server gave none', () => {
    const answer = { replies: { ask: { action: 'accept' as const, content: { a: 1 } } } };
    const inputResponses = { ask: { action: 'accept', content: { a: 1 } } };
    expect(toAnswerParams({ answer, state: '' })).toEqual({ inputResponses, requestState: '' });
    expect(toAnswerParams({ answer })).toEqual({ inputResponses });
  });
});

describe('followState', () => {
  it('stops when the call is cancelled', async () => {
    const again = inputRequired({ requestState: 'more' });
    const send = jest.fn(async () => again);
    const stop = new AbortController();
    const call = followState(send, undefined, { signal: stop.signal });
    stop.abort();
    await expect(call).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1, 7])('sends the call again as often as the server may ask: %p', async (max) => {
    const again = inputRequired({ requestState: 'more' });
    const send = jest.fn(async () => again);
    await expect(followState(send, undefined, { resend: { max, delay: 1 } })).resolves.toBe(again);
    expect(send).toHaveBeenCalledTimes(max + 1);
  });
});
