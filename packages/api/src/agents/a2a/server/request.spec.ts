import { TaskState } from '@a2a-js/sdk';
import { readCall, readRpcId, writeCursor } from './request';
import { encodeError, encodeRefusal } from './errors';
import { TextUnavailable } from '~/protection';

const LIMIT = 100;
const message = (fields: object = {}) => ({
  message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'Hello' }], ...fields },
});
const read = (method: string, params: unknown, version: string | undefined = '1.0') =>
  readCall({ jsonrpc: '2.0', id: 1, method, params }, version, LIMIT);
const codeOf = (work: () => unknown): number | undefined => {
  try {
    work();
  } catch (error) {
    return encodeError(error).code;
  }
};

const [NOT_FOUND, PUSH, UNSUPPORTED, CONTENT, VERSION, PARAMS] = [
  -32001, -32003, -32004, -32005, -32009, -32602,
];

it('reads a message, and how its sender wants the answer', () => {
  expect(read('SendMessage', message({ contextId: 'c' }))).toEqual({
    method: 'send',
    reply: 'wait',
    message: { id: 'm', text: 'Hello', contextId: 'c' },
  });
  const now = { ...message(), configuration: { returnImmediately: true, historyLength: 0 } };
  expect(read('SendMessage', now)).toMatchObject({ reply: 'now', historyLength: 0 });
  expect(read('SendStreamingMessage', message())).toMatchObject({ reply: 'stream' });
  const parts = [{ text: 'One' }, { text: 'Two' }];
  expect(read('SendMessage', message({ parts }))).toMatchObject({ message: { text: 'One\nTwo' } });
});

it.each([
  ['no version, which means 0.3', VERSION, () => read('GetTask', { id: 't' }, '')],
  ['an older version', VERSION, () => read('GetTask', { id: 't' }, '0.3')],
  ['a batch', PARAMS, () => readCall([{ jsonrpc: '2.0' }], '1.0', LIMIT)],
  ['no body', PARAMS, () => readCall(undefined, '1.0', LIMIT)],
  ['no parameters', PARAMS, () => read('GetTask', undefined)],
  ['no task id', PARAMS, () => read('GetTask', {})],
  ['an id of any length', NOT_FOUND, () => read('GetTask', { id: 'x'.repeat(300) })],
  ['no message id', PARAMS, () => read('SendMessage', message({ messageId: '' }))],
  ['a message of an agent', PARAMS, () => read('SendMessage', message({ role: 'ROLE_AGENT' }))],
  ['an empty message', PARAMS, () => read('SendMessage', message({ parts: [{ text: ' ' }] }))],
  [
    'a message over the limit',
    PARAMS,
    () => read('SendMessage', message({ parts: [{ text: 'ä'.repeat(51) }] })),
  ],
  [
    'a file',
    CONTENT,
    () => read('SendMessage', message({ parts: [{ url: 'https://example.com/a.pdf' }] })),
  ],
  [
    'a client that takes no text',
    CONTENT,
    () =>
      read('SendMessage', {
        ...message(),
        configuration: { acceptedOutputModes: ['image/png'] },
      }),
  ],
  [
    'an address to call back',
    PUSH,
    () =>
      read('SendMessage', {
        ...message(),
        configuration: { taskPushNotificationConfig: { url: 'https://example.com' } },
      }),
  ],
  ['push notifications', PUSH, () => read('CreateTaskPushNotificationConfig', {})],
  ['the extended card', UNSUPPORTED, () => read('GetExtendedAgentCard', {})],
  ['a page of any size', PARAMS, () => read('ListTasks', { pageSize: 101 })],
  ['a page token that is not ours', PARAMS, () => read('ListTasks', { pageToken: 'abc' })],
])('refuses %s', (_case, code, work) => {
  expect(codeOf(work)).toBe(code);
});

it('reads a list, and takes up where a page ended', () => {
  const last = { updatedAt: new Date(1234), responseId: 'resp_1' };
  expect(
    read('ListTasks', {
      pageToken: writeCursor(last),
      status: 'TASK_STATE_WORKING',
      statusTimestampAfter: '2026-01-01T00:00:00Z',
    }),
  ).toEqual({
    method: 'list',
    limit: 50,
    after: last,
    artifacts: false,
    state: TaskState.TASK_STATE_WORKING,
    updatedAfter: new Date('2026-01-01T00:00:00Z'),
  });
});

it('repeats only an id that JSON-RPC allows', () => {
  expect(['a', 7, 1.5, null, {}, undefined].map((id) => readRpcId({ id }))).toEqual([
    'a',
    7,
    null,
    null,
    null,
    null,
  ]);
  expect(readRpcId([])).toBeNull();
});

it('says that a message can be sent again while the keys for private text are missing', () => {
  expect(encodeError(new TextUnavailable())).toMatchObject({
    message: 'The service is unavailable. Try again later.',
    data: [{ reason: 'UNAVAILABLE' }],
  });
});

it('never repeats the text of an error or of a refusal that is not its own', () => {
  const texts = [
    encodeError(new Error('secret')),
    encodeError('secret'),
    encodeRefusal(400, { error: { code: 'content_policy_violation', message: 'secret' } }),
    encodeRefusal(400, { error: { code: 'constructor', message: 'secret' } }),
    encodeRefusal(403, { error: 'secret' }),
    encodeRefusal(429, undefined),
    encodeRefusal(503, { error: { code: 7 } }),
  ].map((error) => JSON.stringify(error));
  for (const text of texts) expect(text).not.toContain('secret');
  expect(texts[5]).toContain('RATE_LIMIT_EXCEEDED');
});
