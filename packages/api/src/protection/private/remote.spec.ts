import { filterPiiStarterPatternSchema, PII_MARKER_TYPES } from 'librechat-data-provider';
import type { FiltersConfig, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { Request, RequestHandler, Response } from 'express';
import { createRemoteTextRedaction, REDACTIONS_HEADER, RefusedText } from './remote';
import { createMemoryTextKeys } from './keys.helper';
import { inspectContent } from '../runtime';
import { messageText } from './redact';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const ADA = 'ada.lovelace@example.org';
const BOB = 'bob@example.org';
const MARKER = /\[EMAIL_1_[a-p]{16}\]/g;

const redacting = (extra = {}): FiltersConfig => ({
  messages: { pii: { action: 'redact', starterPatterns: ['email_address'], ...extra } },
});

function create(
  filters: FiltersConfig | undefined = redacting(),
  { legacy, key = 'ab'.repeat(32) }: { legacy?: MessageFilterPiiConfig; key?: string } = {},
) {
  const store = createMemoryTextKeys();
  const read = jest.spyOn(store, 'getUserTextKey');
  const redaction = createRemoteTextRedaction({
    store,
    getKey: () => key,
    getFilters: () => filters,
    getLegacyPii: () => legacy,
  });
  /** Sends a body through a step, and says what became of it. */
  async function send<Body extends object>(
    step: RequestHandler,
    body: Body,
    user = 'ada',
    key: { apiKeyBound?: boolean } = {},
  ) {
    const sent = structuredClone(body);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    const next = jest.fn();
    await step(
      { body: sent, user: { id: user }, ...key } as unknown as Request,
      res as unknown as Response,
      next,
    );
    return { body: sent, res, next };
  }
  return { redaction, send, read, store };
}

const markers = (value: unknown): string[] => JSON.stringify(value).match(MARKER) ?? [];

it('replaces the text of user messages in Chat Completions, whole or in parts', async () => {
  const { redaction, send } = create();
  const file = { type: 'file', file: { filename: 'notes.txt', file_data: 'data:,x' } };
  const { body, res, next } = await send(redaction.completions, {
    model: 'agent',
    messages: [
      { role: 'user', content: `Write to ${ADA}` },
      { role: 'assistant', content: 'To whom?' },
      { role: 'user', content: [{ type: 'text', text: `${BOB}, then ${ADA}` }, file] },
    ],
  });
  const [ada, bob, again] = markers(body);
  expect(again).toBe(ada);
  expect(bob).not.toBe(ada);
  expect(body).toEqual({
    model: 'agent',
    messages: [
      { role: 'user', content: `Write to ${ada}` },
      { role: 'assistant', content: 'To whom?' },
      { role: 'user', content: [{ type: 'text', text: `${bob}, then ${ada}` }, file] },
    ],
  });
  expect(res.setHeader).toHaveBeenCalledWith(REDACTIONS_HEADER, '3');
  expect(next).toHaveBeenCalledWith();
});

it('replaces the input of the Responses API, as one string or in messages', async () => {
  const { redaction, send } = create();
  const whole = await send(redaction.responses, { input: `Write to ${ADA}` });
  const [ada] = markers(whole.body);
  expect(whole.body.input).toBe(`Write to ${ada}`);
  const output = { type: 'function_call_output', call_id: '1', output: ADA };
  const listed = await send(redaction.responses, {
    instructions: `Never tell ${ADA}`,
    input: [
      { role: 'user', content: ADA },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: ADA }] },
      { role: 'system', content: ADA },
      { role: 'assistant', content: [{ type: 'output_text', text: ADA }] },
      output,
    ],
  });
  /* What is not a person's own text stays, for the filters of the route to refuse. */
  expect(listed.body).toEqual({
    instructions: `Never tell ${ADA}`,
    input: [
      { role: 'user', content: ada },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: ada }] },
      { role: 'system', content: ADA },
      { role: 'assistant', content: [{ type: 'output_text', text: ADA }] },
      output,
    ],
  });
});

it('replaces the input of an event and the message of another agent, not a payload', async () => {
  const { redaction, send } = create();
  const { body } = await send(redaction.events, {
    input: `Write to ${ADA}`,
    event: { payload: { from: ADA } },
  });
  const [ada] = markers(body);
  expect(body).toEqual({ input: `Write to ${ada}`, event: { payload: { from: ADA } } });
  const req = { user: { id: 'ada' } } as unknown as Request;
  await expect(redaction.message(req, `Write to ${ADA}`)).resolves.toBe(`Write to ${ada}`);
});

it('gives a value the same marker in every request of a person, and another one to others', async () => {
  const { redaction, send } = create();
  const first = await send(redaction.responses, { input: ADA });
  const later = await send(redaction.responses, { input: `${BOB} and ${ADA}` });
  const other = await send(redaction.responses, { input: ADA }, 'bob');
  expect(markers(later.body)[1]).toBe(first.body.input);
  expect(other.body.input).toMatch(MARKER);
  expect(other.body.input).not.toBe(first.body.input);
});

it('keeps what a caller wrote that looks like a marker', async () => {
  const { redaction, send } = create();
  const { body } = await send(redaction.completions, {
    messages: [
      { role: 'user', content: ADA },
      { role: 'user', content: `What is [EMAIL_1]? ${BOB}` },
    ],
  });
  expect(body.messages[1].content).toMatch(/^What is \[EMAIL_1\]\? \[EMAIL_1_[a-p]{16}\]$/);
});

it('finds nothing in its own markers, whichever ready-made pattern is on', async () => {
  const { redaction, send } = create();
  const { body } = await send(redaction.completions, {
    messages: Array.from({ length: 200 }, (_, index) => ({
      role: 'user',
      content: `person${index}@example.org`,
    })),
  });
  const ids = markers(body);
  expect(new Set(ids).size).toBe(200);
  const texts = PII_MARKER_TYPES.split('|').flatMap((type) =>
    ids.map((id) => messageText(`Write to ${id.replace('EMAIL', type)} now`)),
  );
  const filters: FiltersConfig = {
    messages: { pii: { starterPatterns: [...filterPiiStarterPatternSchema.options] } },
  };
  expect(inspectContent(texts, { filters })).toBeNull();
});

it('asks for no key and changes nothing where nothing is found, or `redact` is off', async () => {
  const body = { messages: [{ role: 'user', content: 'Hello' }] };
  const { redaction, send, read } = create();
  const { res, next, ...same } = await send(redaction.completions, body);
  expect(same.body).toEqual(body);
  expect(next).toHaveBeenCalledWith();
  expect(res.setHeader).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  for (const filters of [
    undefined,
    redacting({ action: 'block' }),
    redacting({ action: 'audit' }),
  ]) {
    const off = create(filters ?? {});
    const kept = await off.send(off.redaction.responses, { input: ADA });
    expect(kept.body.input).toBe(ADA);
    expect(kept.next).toHaveBeenCalledWith();
    expect(off.read).not.toHaveBeenCalled();
  }
});

it('leaves the request of a Slack connection to the filters, as its message record has it', async () => {
  const { redaction, send, read } = create();
  const sent = { model: 'agent', input: `Write to ${ADA}` };
  const { body, res, next } = await send(redaction.responses, sent, 'ada', { apiKeyBound: true });
  expect(body).toEqual(sent);
  expect(res.setHeader).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
});

describe('where a value cannot be replaced', () => {
  const long = 'x'.repeat(100);
  const withDamagedKey = () => {
    const made = create();
    made.read.mockResolvedValue('v1:damaged');
    return made;
  };

  it.each([
    ['whose stored key does not open', withDamagedKey],
    ['over the limit', () => create(redacting({ maxCharacters: 50 }))],
    ['with too many values', () => create(redacting({ maxMatches: 1 }))],
  ])('refuses the request %s, with none of it changed', async (_name, make) => {
    const { redaction, send } = make();
    const input = [ADA, `${BOB} ${long}`].map((content) => ({ role: 'user', content }));
    const responses = await send(redaction.responses, { input });
    expect(responses.next).not.toHaveBeenCalled();
    expect(responses.body).toEqual({ input });
    expect(responses.res.status).toHaveBeenCalledWith(400);
    const error = {
      message: 'Submitted content contains an email address. Remove it and try again.',
      type: 'invalid_request',
      param: null,
      code: 'content_filter_block',
    };
    expect(responses.res.json).toHaveBeenCalledWith({ error });
    const completions = await send(redaction.completions, { messages: input });
    expect(completions.res.json).toHaveBeenCalledWith({
      error: { ...error, type: 'invalid_request_error' },
    });
    const req = { user: { id: 'ada' } } as unknown as Request;
    await expect(redaction.message(req, `${ADA} ${BOB} ${long}`)).rejects.toThrow(RefusedText);
    /* The filters behind this step read the same text and refuse it in the route's own words. */
    const event = await send(redaction.events, { input: `${ADA} ${BOB} ${long}` });
    expect(event.next).toHaveBeenCalledWith();
    expect(event.res.json).not.toHaveBeenCalled();
  });

  it.each([
    ['a key cannot be read', 'getUserTextKey'],
    ['a key cannot be stored', 'addUserTextKey'],
    ['the deployment key is not valid', undefined],
  ] as const)('asks to try again while %s', async (_name, failing) => {
    const { redaction, send, store } = create(redacting(), failing ? {} : { key: 'no key' });
    if (failing) jest.spyOn(store, failing).mockRejectedValue(new Error('no primary'));
    const input = `Write to ${ADA}`;
    const messages = [{ role: 'user', content: input }];
    const req = { user: { id: 'ada' } } as unknown as Request;
    for (const answer of [
      send(redaction.completions, { messages }),
      send(redaction.responses, { input }),
      send(redaction.events, { input }),
      redaction.message(req, input),
    ]) {
      await expect(answer).rejects.toMatchObject({
        name: 'TextUnavailable',
        statusCode: 503,
        body: { error: { type: 'server_error', code: 'service_unavailable' } },
      });
    }
    const { next } = await send(redaction.responses, { input: 'Hello' });
    expect(next).toHaveBeenCalledWith();
  });

  it('lets a long history pass that holds nothing to replace', async () => {
    const { redaction, send } = create(redacting({ maxCharacters: 50 }));
    const { next, res } = await send(redaction.completions, {
      messages: [{ role: 'user', content: long }],
    });
    expect(next).toHaveBeenCalledWith();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('refuses what `messageFilter` blocks, in its words', async () => {
    const legacy: MessageFilterPiiConfig = {
      starterPatterns: [],
      customPatterns: [{ id: 'code', label: 'project code', regex: 'BLUE-\\d+' }],
    };
    const { redaction, send } = create(redacting(), { legacy });
    const { res, next } = await send(redaction.completions, {
      messages: [{ role: 'user', content: `BLUE-1 ${ADA}` }],
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      error: {
        message: 'Message contains a project code. Remove it and try again.',
        type: 'invalid_request_error',
        param: null,
        code: 'message_filter_pii_block',
      },
    });
  });
});
