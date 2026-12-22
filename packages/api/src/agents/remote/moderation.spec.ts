import express from 'express';
import request from 'supertest';
import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { createRemoteModeration } from './moderation';

jest.mock('../responses/worker', () => ({ getBackgroundResponseWorkerRecord: jest.fn() }));

const on = { OPENAI_MODERATION: 'true' };

function route(
  protocol: 'chat.completions' | 'responses',
  {
    env = on,
    config,
    verdict = async () => false,
  }: {
    env?: { OPENAI_MODERATION?: string };
    config?: Partial<AppConfig>;
    verdict?: () => Promise<boolean>;
  } = {},
) {
  const isTextFlagged = jest.fn(verdict);
  const run = jest.fn();
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    Object.assign(req, { config });
    next();
  });
  app.post('/', createRemoteModeration(protocol, env, { isTextFlagged }), (_, res) => {
    run();
    res.json({ ran: true });
  });
  const send = (body: object) => request(app).post('/').send(body);
  return { send, run, isTextFlagged };
}

const user = (content: unknown) => ({ role: 'user', content });
const text = (value: string) => ({ type: 'input_text', text: value });
const assistant = (content: string) => ({ role: 'assistant', content });

describe('createRemoteModeration', () => {
  beforeEach(() => {
    jest.mocked(getBackgroundResponseWorkerRecord).mockReset();
  });

  it.each([
    ['chat.completions', { messages: [user('Bad')] }, 'invalid_request_error'],
    ['responses', { input: 'Bad' }, 'invalid_request'],
    ['responses', { input: 'Bad', background: true }, 'invalid_request'],
  ] as const)('refuses flagged text on %s before the run', async (protocol, body, type) => {
    const { send, run } = route(protocol, { verdict: async () => true });

    const answer = await send(body);

    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatchObject({ type, code: 'content_policy_violation' });
    expect(run).not.toHaveBeenCalled();
  });

  it('checks text split over parts as a whole, whatever its part type', async () => {
    const { send, isTextFlagged } = route('responses');

    await send({
      input: [
        user([
          { type: 'input_text', text: 'for' },
          { type: 'refusal', refusal: 'bidden' },
          { type: 'input_image', image_url: 'https://example.com/a.png' },
        ]),
      ],
    });

    expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['for\nbidden'] }));
  });

  const call = { type: 'function_call', call_id: 'call_1', name: 'look', arguments: '{}' };
  const result = { type: 'function_call_output', call_id: 'call_1', output: 'x' };
  it.each([
    ['all messages of the last user turn', [user('One'), user('Two')], ['One', 'Two']],
    ['nothing of earlier turns', [user('Old'), assistant('Yes'), user('New')], ['New']],
    ['the turn before a prefilled answer', [user('Hi'), assistant('Well')], ['Hi']],
    [
      'a turn split by a system message',
      [user('One'), { role: 'system', content: 'Be kind' }, user('Two')],
      ['One', 'Two'],
    ],
  ])('checks %s on both routes', async (_name, turns, texts) => {
    const chat = route('chat.completions');
    const responses = route('responses');
    await chat.send({ messages: turns }).expect(200);
    await responses.send({ input: turns }).expect(200);
    for (const { isTextFlagged } of [chat, responses]) {
      expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts }));
    }
  });

  it.each([
    [
      'the turn before a tool result',
      'chat.completions',
      { messages: [user('Look'), assistant(''), { role: 'tool', content: 'x' }] },
    ],
    ['the turn before a function call', 'responses', { input: [user('Look'), call, result] }],
    [
      'a chat message that claims an item type',
      'chat.completions',
      { messages: [{ ...user('Look'), type: 'function_call' }] },
    ],
    [
      'an input message of a role that runs as the user',
      'responses',
      { input: [{ type: 'message', role: 'tool', content: 'Look' }] },
    ],
  ] as const)('checks %s', async (_name, protocol, body) => {
    const { send, isTextFlagged } = route(protocol);
    await send(body).expect(200);
    expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Look'] }));
  });

  it.each([
    ['chat.completions', { type: 'image_url', image_url: { url: 'https://a.test/a.png' } }],
    ['responses', { type: 'input_image', image_url: 'https://a.test/a.png' }],
    ['responses', { type: 'input_file', filename: 'notes.txt' }],
  ] as const)('does not go back to an earlier turn on %s for %j', async (protocol, part) => {
    const { send, run, isTextFlagged } = route(protocol);
    const turns = [user('Old'), assistant('Yes'), user([part])];
    await send({ messages: turns, input: turns }).expect(200);
    expect(isTextFlagged).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('checks the text beside an image, and the messages before it in the same turn', async () => {
    const { send, isTextFlagged } = route('responses');
    const image = { type: 'input_image', image_url: 'https://a.test/a.png' };
    await send({ input: [user('One'), user([image]), user([image, null, text('Two')])] });
    expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['One', 'Two'] }));
  });

  it('reads only the field its protocol runs', async () => {
    const { send, isTextFlagged } = route('responses');
    await send({ messages: [user('Decoy')], input: 'Real' });
    expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Real'] }));
  });

  it.each([
    ['moderation is off', { env: {} }, { input: 'Hi' }],
    ['nothing new is said', {}, { input: [] }],
    ['the input is malformed', {}, { input: [null, 5, { content: 7 }] }],
  ])('asks nobody when %s', async (_name, options, body) => {
    const { send, run, isTextFlagged } = route('responses', options);
    await send(body).expect(200);
    expect(isTextFlagged).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not check a background response again in its worker', async () => {
    jest
      .mocked(getBackgroundResponseWorkerRecord)
      .mockReturnValue({} as ReturnType<typeof getBackgroundResponseWorkerRecord>);
    const { send, isTextFlagged } = route('responses');
    await send({ input: 'Hi' }).expect(200);
    expect(isTextFlagged).not.toHaveBeenCalled();
  });

  it.each([
    ['chat.completions', (text: string) => ({ messages: [user(text)] })],
    ['responses', (text: string) => ({ input: text })],
  ] as const)(
    'leaves text a content filter blocks on %s to the run, unsent',
    async (protocol, body) => {
      const config: Partial<AppConfig> = {
        messageFilter: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'badge', label: 'badge', regex: 'BADGE-\\d+' }],
          },
        },
      };
      const { send, run, isTextFlagged } = route(protocol, { config });

      await send(body('My badge is BADGE-123')).expect(200);
      expect(isTextFlagged).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);

      await send(body('My badge is lost')).expect(200);
      expect(isTextFlagged).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['responses', { type: 'input_image', image_url: 'https://a.test/a.png', text: 'BADGE-123' }],
    ['chat.completions', { type: 'refusal', refusal: 'BADGE-123' }],
  ] as const)('filters what it sends on %s, also text the run ignores', async (protocol, part) => {
    const config: Partial<AppConfig> = {
      messageFilter: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'badge', label: 'badge', regex: 'BADGE-\\d+' }],
        },
      },
    };
    const { send, isTextFlagged } = route(protocol, { config });
    const turn = [user([part]), user('Hi')];
    await send({ messages: turn, input: turn }).expect(200);
    expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Hi'] }));
  });

  it.each(['text', 'content_part'])('keeps to a filter for the field %s alone', async (field) => {
    const pii = {
      fields: [field],
      starterPatterns: [],
      customPatterns: [{ id: 'badge', label: 'badge', regex: 'BADGE-\\d+' }],
    };
    const config = { filters: { messages: { pii } } } as Partial<AppConfig>;
    for (const content of ['BADGE-123', [text('BADGE-123')]]) {
      const { send, isTextFlagged } = route('responses', { config });
      await send({ input: [user(content), user('Hi')] }).expect(200);
      expect(isTextFlagged).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Hi'] }));
    }
  });

  it('refuses with a 503 when the service gives no verdict, and says nothing of why', async () => {
    const log = jest.spyOn(logger, 'error').mockImplementation();
    const { send, run } = route('chat.completions', {
      verdict: async () => {
        const secret = 'sk-123 was rejected';
        throw Object.assign(new Error(secret), {
          response: { status: 401, headers: { authorization: secret }, data: secret },
        });
      },
    });

    const answer = await send({ messages: [user('Hi')] });

    expect(answer.status).toBe(503);
    expect(answer.body.error).toMatchObject({
      type: 'server_error',
      code: 'moderation_unavailable',
    });
    expect(JSON.stringify(answer.body)).not.toContain('sk-123');
    expect(log.mock.calls).toEqual([
      ['[Agents API] Moderation check failed', { type: 'Error', status: 401 }],
    ]);
    log.mockRestore();
    expect(run).not.toHaveBeenCalled();
  });
});
