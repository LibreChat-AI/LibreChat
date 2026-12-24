import { ErrorTypes } from 'librechat-data-provider';
import { validateResponseRequest } from '../responses/service';
import { createRemoteRunFailure } from '../failures/remote';
import { validateRequest } from '../openai/service';
import { getAgentErrorMetadata } from '../errors';
import { NOTHING_TO_SEND_MESSAGE } from './empty';

const user = (content: unknown) => ({ type: 'message', role: 'user', content });

describe('a request with nothing to send', () => {
  it.each([
    ['no input', []],
    ['an unknown item', [{ type: 'mystery' }]],
    ['an item reference alone', [{ type: 'item_reference', id: 'msg_1' }]],
    ['reasoning alone', [{ type: 'reasoning', summary: [] }]],
    ['system text alone', [{ role: 'system', content: 'Be brief.' }]],
    ['developer text alone', [{ role: 'developer', content: 'Be brief.' }]],
    ['empty content', [user([])]],
    ['a null part', [user([null])]],
    ['an unknown part', [user([{ type: 'mystery' }])]],
  ])('refuses a Responses request with %s', (_name, input) => {
    expect(validateResponseRequest({ model: 'agent_1', input })).toEqual({
      valid: false,
      error: NOTHING_TO_SEND_MESSAGE,
    });
  });

  it.each([
    ['system text alone', [{ role: 'system', content: 'Be brief.' }]],
    ['developer text alone', [{ role: 'developer', content: 'Be brief.' }]],
    ['empty content', [{ role: 'user', content: [] }]],
    ['an assistant turn without content', [{ role: 'assistant', content: null }]],
  ])('refuses a Chat Completions request with %s', (_name, messages) => {
    expect(validateRequest({ model: 'agent_1', messages })).toEqual({
      valid: false,
      error: NOTHING_TO_SEND_MESSAGE,
    });
  });

  it.each([
    ['text', 'Hi'],
    ['an empty string', ''],
    ['a message', [user('Hi')]],
    ['an assistant message', [{ type: 'message', role: 'assistant', content: 'Earlier.' }]],
    ['an image', [user([{ type: 'input_image', file_id: 'file_1' }])]],
    ['a file', [user([{ type: 'input_file', file_id: 'file_1' }])]],
  ])('accepts a Responses request with %s', (_name, input) => {
    expect(validateResponseRequest({ model: 'agent_1', input }).valid).toBe(true);
  });

  it.each([
    ['an earlier response', { input: [], previous_response_id: 'resp_1' }],
    ['a skill to run', { input: [], manualSkills: ['summarize'] }],
  ])('leaves a request with %s to the run', (_name, request) => {
    expect(validateResponseRequest({ model: 'agent_1', ...request }).valid).toBe(true);
  });

  it('tells the caller the same when the run is what finds it', () => {
    const error = new Error(JSON.stringify({ type: ErrorTypes.EMPTY_MESSAGES, info: 'pruned' }));
    const failure = createRemoteRunFailure({
      logger: { debug: jest.fn(), error: jest.fn() },
      source: '[test]',
      responseId: 'resp_1',
      protectionEnabled: false,
    });

    expect(getAgentErrorMetadata(error)).toEqual({ status: 400, code: ErrorTypes.EMPTY_MESSAGES });
    expect(failure.describe(error, [])).toBe(NOTHING_TO_SEND_MESSAGE);
  });
});
