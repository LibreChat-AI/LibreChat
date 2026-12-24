import { ErrorTypes } from 'librechat-data-provider';
import { validateResponseRequest } from '../responses/service';
import { createRemoteRunFailure } from '../failures/remote';
import { validateRequest } from '../openai/service';
import { getAgentErrorMetadata } from '../errors';
import { NOTHING_TO_SEND_MESSAGE } from './empty';

const user = (content: unknown) => ({ type: 'message', role: 'user', content });
/** An agent that reads the system messages of a caller as instructions, and one that does not. */
const agent = { id: 'agent_1' };
const closed = { id: 'agent_1', allow_caller_instructions: false };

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
    expect(validateResponseRequest({ model: 'agent_1', input }, { agent })).toEqual({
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
    expect(validateRequest({ model: 'agent_1', messages }, { agent })).toEqual({
      valid: false,
      error: NOTHING_TO_SEND_MESSAGE,
    });
  });

  it.each([
    ['of an agent that reads it as the person', 'Be brief.', closed],
    ['that is not text', [{ type: 'image_url', image_url: { url: 'data:,' } }], agent],
    ['before the agent is known', 'Be brief.', undefined],
  ])('accepts a system message %s', (_name, content, asked) => {
    const messages = [{ role: 'system', content }];
    expect(validateRequest({ model: 'agent_1', messages }, { agent: asked }).valid).toBe(true);
  });

  it('accepts a developer message of a Responses caller that the agent reads as the person', () => {
    const input = [{ role: 'developer', content: 'Be brief.' }];
    expect(validateResponseRequest({ model: 'agent_1', input }, { agent: closed }).valid).toBe(
      true,
    );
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

  it('does not blame the request for an agent that fills the window by itself', () => {
    const info = 'Instructions (9000 tokens) exceed maxContextTokens (8000).';
    const error = new Error(JSON.stringify({ type: ErrorTypes.EMPTY_MESSAGES, info }));

    expect(getAgentErrorMetadata(error)?.status).toBeUndefined();
  });
});
