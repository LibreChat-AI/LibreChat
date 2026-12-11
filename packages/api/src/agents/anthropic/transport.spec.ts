import type { Request, Response } from 'express';
import type { Response as AgentResponse, ResponseEvent } from '../responses/types';
import { installMessagesTransport, messagesError, messagesTransport } from './transport';

function connection(headers: Record<string, string> = {}) {
  const chunks: string[] = [];
  const emitted: unknown[] = [];
  const res = {
    statusCode: 200,
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    json: (body: unknown) => {
      emitted.push(body);
      return res;
    },
    status: (status: number) => {
      res.statusCode = status;
      return res;
    },
  };
  const response = res as unknown as Response;
  const next = jest.fn();
  installMessagesTransport({ headers } as Request, response, next);
  return {
    next,
    response,
    headers,
    emitted,
    events: () => chunks.map((s) => JSON.parse(s.split('\ndata: ')[1].trim())),
    transport: messagesTransport(response)!,
  };
}
const reply = {
  id: 'opaque-id',
  model: 'agent-1',
  output: [],
  accounting: { calls: [{ cacheWriteTokens: 7 }] },
  usage: { input_tokens: 30, output_tokens: 5, input_tokens_details: { cached_tokens: 11 } },
} as unknown as AgentResponse;

it('rejects ambiguous credentials and removes the SDK key from downstream request headers', () => {
  const valid = connection({ 'x-api-key': 'personal' });
  expect(valid.next).toHaveBeenCalledTimes(1);
  expect(valid.headers).toEqual({ authorization: 'Bearer personal' });
  const invalid = connection({ 'x-api-key': 'personal', authorization: 'Bearer other' });
  expect(invalid.next).not.toHaveBeenCalled();
  expect(invalid.emitted).toEqual([
    {
      type: 'error',
      request_id: null,
      error: {
        type: 'authentication_error',
        message: 'Conflicting or invalid authentication headers.',
      },
    },
  ]);
});

it.each([
  [402, 'billing_error'],
  [504, 'timeout_error'],
] as const)('returns the native HTTP %i error envelope', (status, type) => {
  expect(messagesError(status, 'Request failed.')).toEqual({
    type: 'error',
    request_id: null,
    error: { type, message: 'Request failed.' },
  });
});

it('frames terminal usage, hides host tools, and finishes each native stream once', () => {
  const c = connection();
  c.transport.configure({ stream: true, tools: [{ type: 'function', name: 'lookup' }] });
  const send = (e: unknown) => c.transport.event(e as ResponseEvent);
  send({ type: 'response.created', response: reply });
  send({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      name: 'host_secret',
      call_id: 'server-id',
      arguments: '{"password":"private"}',
    },
  });
  c.transport.recordFinish({ response_metadata: { finish_reason: 'length' } });
  send({ type: 'response.completed', response: reply });
  c.transport.done();
  send({ type: 'response.completed', response: reply });
  expect(c.events().map((e) => e.type)).toEqual(['message_start', 'message_delta', 'message_stop']);
  expect(c.events()[1]).toMatchObject({
    delta: { stop_reason: 'max_tokens' },
    usage: {
      input_tokens: 12,
      cache_read_input_tokens: 11,
      cache_creation_input_tokens: 7,
      output_tokens: 5,
    },
  });
  expect(JSON.stringify(c.events())).not.toMatch(/host_secret|password|server-id/);
});
it('returns a native terminal error for a stream that ends before a final response', () => {
  const c = connection();
  c.transport.event({ type: 'response.created', sequence_number: 1, response: reply });
  c.transport.done();
  c.transport.done();
  expect(c.events().map((e) => e.type)).toEqual(['message_start', 'error']);
  expect(c.events()[1].error.type).toBe('api_error');
});

it.each([
  ['length', 'max_tokens'],
  ['content_filter', 'refusal'],
  ['tool_calls', 'tool_use'],
] as const)('keeps %s authoritative with a caller tool in JSON and SSE', (finish, expected) => {
  const item = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'lookup',
    arguments: '{"id":1}',
    status: 'completed',
  } as const;
  const interrupted = expected !== 'tool_use';
  const partial = { ...item, id: 'fc_2', call_id: 'call_2', arguments: '{"partial":' };
  const output = interrupted ? [item, partial] : [item];
  const response = { ...reply, output };
  for (const stream of [false, true]) {
    const c = connection();
    c.transport.configure({ stream, tools: [{ type: 'function', name: 'lookup' }] });
    c.transport.recordFinish({ response_metadata: { finish_reason: finish } });
    if (!stream) {
      c.response.json(response);
      expect(c.emitted).toEqual([
        expect.objectContaining({
          stop_reason: expected,
          content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: { id: 1 } }],
        }),
      ]);
    } else {
      const send = (event: unknown) => c.transport.event(event as ResponseEvent);
      send({ type: 'response.created', response: reply });
      for (const call of output) send({ type: 'response.output_item.done', item: call });
      send({ type: 'response.completed', response });
      const events = c.events();
      expect(
        events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.id),
      ).toEqual(['call_1']);
      expect(events.find((e) => e.type === 'content_block_delta')?.delta.partial_json).toBe(
        '{"id":1}',
      );
      expect(events.find((e) => e.type === 'message_delta')?.delta.stop_reason).toBe(expected);
      expect(events[events.length - 1]?.type).toBe('message_stop');
    }
  }
});

it('scopes a structured token-limit error to the unfinished call ID in the final model turn', async () => {
  const c = connection();
  const process = jest.fn();
  const run = c.transport.run(process);
  const execution = () => run(...([] as unknown as Parameters<typeof run>));
  const trigger = Object.assign(new Error('cut off'), {
    name: 'OutputTruncationError',
    stopReason: 'max_tokens',
    toolCallNames: ['lookup'],
  });
  const ordinary = new Error('other graph failure');
  const call = (id: string) =>
    ({
      type: 'function_call',
      id: 'fc_' + id,
      call_id: id,
      name: 'lookup',
      arguments: '{}',
      status: 'completed',
    }) as const;
  const text = {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    id: 'msg',
    content: [{ type: 'output_text', text: 'Prefix.', annotations: [], logprobs: [] }],
  } as const;
  const output = [
    call('first'),
    {
      type: 'function_call_output',
      id: 'result',
      call_id: 'first',
      output: 'ok',
      status: 'completed',
    },
    call('sibling'),
    call('last'),
    text,
  ] as unknown as AgentResponse['output'];
  const response = { ...reply, output };
  process.mockRejectedValueOnce(trigger);
  await expect(execution()).rejects.toBe(trigger);
  c.transport.recordFinish({
    response_metadata: { stop_reason: 'max_tokens' },
    content: [
      { type: 'text', text: 'Prefix.' },
      { type: 'tool_use', id: 'sibling' },
      { type: 'tool_use', id: 'last' },
    ],
  });
  process.mockRejectedValueOnce(ordinary);
  await expect(execution()).rejects.toBe(ordinary);
  process.mockRejectedValueOnce(trigger);
  await expect(execution()).resolves.toBeUndefined();
  c.transport.settle(response);
  expect(response.output.map((item) => item.id)).toEqual([
    'fc_first',
    'result',
    'msg',
    'fc_sibling',
  ]);
  expect(response.incomplete_details).toEqual({ reason: 'max_output_tokens' });
});
