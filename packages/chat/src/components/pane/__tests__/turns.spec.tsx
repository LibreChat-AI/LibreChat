/**
 * @jest-environment jsdom
 */
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ChatController, ChatControllerOptions } from '../controller';
import type { Answer } from '../../../__fixtures__/server';
import type { ChatPanelEvent } from '../events';
import type { ChatTarget } from '../target';
import { Stream } from '../../../__fixtures__/stream';
import { createChatController } from '../controller';
import { serve } from '../../../__fixtures__/server';
import { ChatPanel } from '../Panel';

const id = 'saved-chat';
const target: ChatTarget = { endpoint: 'openAI', model: 'large' };
const analyst: ChatTarget = { endpoint: 'agents', agentId: 'agent_analyst' };
const prompt = {
  messageId: 'prompt',
  conversationId: id,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Which region led?',
};
const reply = {
  ...prompt,
  messageId: 'answer',
  parentMessageId: 'prompt',
  isCreatedByUser: false,
  endpoint: 'openAI',
  model: 'large',
  text: 'North led.',
};
const SECRET = 'nobody else may read this';
const start = (conversationId: string, createdAt = 3000): Answer => ({
  body: {
    streamId: conversationId,
    conversationId,
    generationCreatedAt: createdAt,
    generationProtocolVersion: 2,
    status: 'started',
  },
});

let routes: Record<string, Answer | undefined>;
let server: ReturnType<typeof serve>;
let events: ChatPanelEvent[];
beforeEach(() => {
  events = [];
  routes = {
    'GET /api/config': { body: {} },
    'GET /api/convos': { body: { conversations: [], nextCursor: null } },
    [`GET /api/convos/${id}`]: {
      body: { conversationId: id, title: 'Regions', endpoint: 'openAI', model: 'large' },
    },
    'GET /api/agents': { body: { data: [{ id: 'agent_analyst', name: 'Analyst' }] } },
    [`GET /api/messages/${id}`]: { body: [prompt, reply] },
    [`GET /api/agents/chat/status/${id}`]: { body: { active: false } },
    'GET /api/agents/chat/status/new-chat': { body: { active: false } },
    'GET /api/messages/new-chat': { body: [] },
    'POST /api/agents/chat/openAI': start('new-chat'),
    'POST /api/agents/chat/agents': start('new-chat'),
    'POST /api/agents/chat/abort': { body: { success: true, aborted: 'new-chat' } },
  };
  server = serve(routes);
});
afterEach(() => {
  jest.useRealTimers();
  server.close();
});

const listen = (event: ChatPanelEvent) => void events.push(event);
const panel = (
  chat: ChatController,
  onEvent: (event: ChatPanelEvent) => void = listen,
  sessionKey = 'reader',
): ReactElement => (
  <StrictMode>
    <ChatPanel
      baseUrl="https://chat.example"
      headers={() => ({})}
      sessionKey={sessionKey}
      chat={chat}
      onEvent={onEvent}
    />
  </StrictMode>
);
const create = (options?: ChatControllerOptions) =>
  createChatController({ defaultTarget: target, ...options });
const ready = (chat: ChatController) =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );
const last = () => Stream.opened[Stream.opened.length - 1];
const opened = (count = 1) => waitFor(() => expect(Stream.opened).toHaveLength(count));
const write = (...frames: object[]) => act(async () => last().write(...frames));
const field = () => screen.getByRole('textbox');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
const asked = (conversationId: string) => ({
  ...prompt,
  messageId: 'asked',
  conversationId,
  text: SECRET,
});
const runs = (conversationId: string) => ({
  created: true,
  message: asked(conversationId),
  turn: { responseMessageId: 'answer-2' },
});
const final = (conversationId: string, fields: object = {}, frame: object = {}) => ({
  final: true,
  conversation: { conversationId },
  requestMessage: asked(conversationId),
  responseMessage: {
    ...reply,
    conversationId,
    messageId: 'answer-2',
    parentMessageId: 'asked',
    text: SECRET,
    ...fields,
  },
  ...frame,
});
const step = {
  event: 'on_run_step',
  data: {
    id: 'step',
    runId: 'answer-2',
    index: 0,
    type: 'message_creation',
    stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
    usage: null,
  },
};
const delta = (text: string) => ({
  event: 'on_message_delta',
  data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
});
const turns = () => events.filter((event) => event.type === 'turn');
const brief = () =>
  turns().map((event) => ('trigger' in event ? `${event.phase} ${event.trigger}` : event.phase));
/** Sends from the composer and waits for the server to have started the turn. */
const ask = async (text = SECRET) => {
  type(text);
  submit();
  await opened();
};

describe('turn events', () => {
  it('tell a turn from its start to its end, by the same id and without its text', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    expect(events).toEqual([]);
    await write(runs('new-chat'));
    await write(
      final('new-chat', {
        content: [
          { type: 'tool_call', tool_call: { id: 'one', name: 'search', args: SECRET } },
          { type: 'text', text: SECRET },
          { type: 'tool_call', tool_call: { id: 'two', name: 'search', args: SECRET } },
        ],
      }),
    );
    const same = { conversationId: 'new-chat', turnId: 'new-chat:3000' };
    await waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual([
      { type: 'conversation', reason: 'created', previousId: null, origin: 'user', ...same },
      {
        type: 'turn',
        phase: 'accepted',
        trigger: 'send',
        origin: 'user',
        draft: 'typed',
        target,
        ...same,
      },
      {
        type: 'turn',
        phase: 'finished',
        resumed: false,
        left: false,
        responseId: 'answer-2',
        durationMs: expect.any(Number),
        firstTextMs: expect.any(Number),
        tools: ['search', 'search'],
        ...same,
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('time the first text of the answer, past the reasoning and tool calls before it', async () => {
    const now = jest.spyOn(Date, 'now');
    const at = (ms: number) => now.mockReturnValue(1_000_000 + ms);
    at(0);
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    at(100);
    await write(runs('new-chat'));
    at(400);
    await write(step, {
      event: 'on_reasoning_delta',
      data: { id: 'step', delta: { content: [{ type: 'think', think: SECRET }] } },
    });
    at(900);
    await write(delta(' \n'));
    at(1500);
    await write(delta('North'));
    at(2500);
    await write(delta(' led.'));
    at(3000);
    await write(final('new-chat'));
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ firstTextMs: 1500, durationMs: 3000 });
    now.mockRestore();
  });

  it.each<[string, object, object, boolean]>([
    ['came whole', {}, {}, true],
    ['was only reasoning', { text: '', content: [{ type: 'think', think: SECRET }] }, {}, false],
    ['failed', { error: true, text: SECRET }, {}, false],
  ])('time the text of a reply that %s', async (_how, fields, frame, timed) => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(final('new-chat', fields, frame));
    await waitFor(() => expect(turns()).toHaveLength(2));
    const [, told] = turns();
    expect('firstTextMs' in told && told.firstTextMs !== undefined).toBe(timed);
  });

  it('say where the text of a message came from', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const send = async (count: number, fill: () => void) => {
      act(fill);
      submit();
      await opened(count);
      await act(async () => last().fail({ code: 'agent_not_found' }));
      await ready(chat);
    };
    await send(1, () => chat.setDraft('Set by the host'));
    expect(field()).toHaveValue('Set by the host');
    await send(2, () => type('Set by the host, then changed'));
    act(() => type(''));
    await send(3, () => type('Typed'));
    expect(turns()).toMatchObject([
      { draft: 'set', phase: 'refused' },
      { draft: 'edited', phase: 'refused' },
      { draft: 'typed', phase: 'refused' },
    ]);
  });

  it.each([
    ['its answer', { status: 403, body: { type: 'ban', message: SECRET } }, undefined, 'ban'],
    ['a failed start', { status: 400, body: { message: SECRET } }, undefined, undefined],
    [
      'its first frame',
      start('new-chat'),
      { error: true, text: JSON.stringify({ type: 'moderation', info: SECRET }) },
      'moderation',
    ],
  ])(
    'name a refusal by the code in %s, and by nothing else',
    async (_where, answer, frame, code) => {
      routes['POST /api/agents/chat/openAI'] = answer;
      const chat = create();
      render(panel(chat));
      await ready(chat);
      type(SECRET);
      submit();
      if (frame) {
        await opened();
        await act(async () => last().fail(frame));
      }
      await waitFor(() => expect(events).toHaveLength(1));
      expect(events).toMatchObject([{ type: 'turn', phase: 'refused', conversationId: null }]);
      expect('code' in events[0] ? events[0].code : undefined).toBe(code);
      expect(JSON.stringify(events)).not.toContain(SECRET);
    },
  );

  it('say nothing of a turn that was never sent', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await chat.send('  ');
    routes['GET /api/agents'] = { body: { data: [] } };
    routes['GET /api/agents/gone'] = { status: 404 };
    await expect(
      chat.send('Hello', { target: { endpoint: 'agents', agentId: 'gone' } }),
    ).resolves.toEqual({ accepted: false, code: 'target_unavailable' });
    expect(turns()).toEqual([]);
  });

  it.each([
    [
      'cut off, without a word of why',
      { unfinished: true },
      {},
      { phase: 'stopped', reason: 'unknown', responseId: 'answer-2' },
    ],
    [
      'stopped elsewhere',
      {},
      { aborted: true },
      { phase: 'stopped', reason: 'unknown', responseId: 'answer-2' },
    ],
    [
      'stopped at the limit of tool calls',
      { unfinished: true, finish_reason: 'tool_call_limit' },
      {},
      { phase: 'stopped', reason: 'tool_call_limit' },
    ],
    [
      'cut off at the output limit',
      { finish_reason: 'length' },
      {},
      { phase: 'finished', reason: 'output_limit' },
    ],
    [
      'out of output before it wrote an answer',
      { content: [{ type: 'error', error: JSON.stringify({ type: 'output_budget_exhausted' }) }] },
      {},
      { phase: 'finished', reason: 'output_limit' },
    ],
    [
      'out of output while forming a tool call',
      { content: [{ type: 'error', error: JSON.stringify({ type: 'tool_call_truncated' }) }] },
      {},
      { phase: 'finished', reason: 'output_limit' },
    ],
    ['complete', { finish_reason: 'stop' }, {}, { phase: 'finished' }],
    [
      'failed',
      { error: true, text: JSON.stringify({ type: 'INPUT_LENGTH', info: SECRET }) },
      {},
      { phase: 'failed', code: 'INPUT_LENGTH' },
    ],
    [
      'replaced by a newer one',
      {},
      { reconcile: true, reconcileReason: 'generation_replaced' },
      { phase: 'stopped', reason: 'replaced', code: 'replaced' },
    ],
  ])('tell a reply that was %s', async (_how, fields, frame, ending) => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(final('new-chat', fields, frame));
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ ...ending, left: false, turnId: 'new-chat:3000' });
    const [, told] = turns();
    expect('reason' in told).toBe('reason' in ending);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  const stop = () =>
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));

  it('tell a reply the reader stopped from one that ended otherwise', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await write(final('new-chat', { unfinished: true }, { aborted: true }));
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ phase: 'stopped', reason: 'user' });
  });

  it('do not blame the reader for a stop the server refused', async () => {
    routes['POST /api/agents/chat/abort'] = { status: 500 };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await waitFor(() =>
      expect(server.calls.some(({ route }) => route === 'POST /api/agents/chat/abort')).toBe(true),
    );
    await act(async () => undefined);
    await write(final('new-chat', { unfinished: true }));
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ phase: 'stopped', reason: 'unknown' });
  });

  it.each([
    ['took', { body: { success: true, aborted: 'new-chat' } }, 'user'],
    ['refused', { status: 500 }, 'unknown'],
    [
      'found too late',
      { body: { success: false, settled: true, terminalStatus: 'aborted' } },
      'unknown',
    ],
  ])('wait for the answer to a stop, which the server %s', async (_how, answer, reason) => {
    let settle = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      settle = resolve;
    });
    routes['POST /api/agents/chat/abort'] = { ...answer, held };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await write(final('new-chat', { unfinished: true }, { aborted: true }));
    expect(brief()).toEqual(['accepted send']);
    await act(async () => settle());
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ phase: 'stopped', reason, conversationId: 'new-chat' });
  });

  it('tell an error that ends a running reply', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => last().fail({ error: true, text: '{"type":"model_stream_closed"}' }));
    await waitFor(() => expect(brief()).toEqual(['accepted send', 'failed']));
  });

  it('name an edited prompt, a new reply and a continued one', async () => {
    const written = {
      ...reply,
      endpoint: 'agents',
      model: 'agent_analyst',
      finish_reason: 'length',
    };
    routes['GET /api/agents/agent_analyst'] = { body: { id: 'agent_analyst', name: 'Analyst' } };
    routes['POST /api/agents/chat/agents'] = start(id);
    routes[`GET /api/messages/${id}`] = { body: [prompt, written] };
    const chat = create({ conversationId: id });
    chat.select(analyst);
    render(panel(chat));
    await ready(chat);
    const refuse = async (count: number) => {
      await opened(count);
      await act(async () => last().fail({ code: 'agent_not_found' }));
      await ready(chat);
    };
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_regenerate' }));
    await refuse(1);
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
    await refuse(2);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_rerun' }));
    await refuse(3);
    expect(brief()).toEqual(['refused regenerate', 'refused continue', 'refused edit']);
    expect(turns().some((event) => 'draft' in event)).toBe(false);
    expect(turns().map((event) => 'replacesId' in event && event.replacesId)).toEqual([
      reply.messageId,
      false,
      false,
    ]);
  });

  it('reach the host before its promise, and the next one after a listener that throws', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const chat = create();
    render(
      panel(chat, (event) => {
        listen(event);
        throw new Error('the host failed');
      }),
    );
    await ready(chat);
    const seen = chat.send(SECRET).then(() => events.length);
    await opened();
    await write(runs('new-chat'), final('new-chat'));
    await expect(seen).resolves.toBeGreaterThanOrEqual(2);
    expect(events.map((event) => event.type)).toEqual(['conversation', 'turn', 'turn']);
  });
});

describe('a reply the panel stops following', () => {
  const over = (createdAt: number) => ({
    body: {
      active: false,
      terminalOutcome: {
        createdAt,
        status: 'complete',
        userMessageId: 'asked',
        responseMessageId: 'answer-2',
      },
    },
  });

  it('still tells how it ended after another chat was opened', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(turns()).toHaveLength(2), { timeout: 4000 });
    expect(turns()[1]).toEqual({
      type: 'turn',
      phase: 'finished',
      conversationId: 'new-chat',
      turnId: 'new-chat:3000',
      resumed: false,
      left: true,
      responseId: 'answer-2',
    });
  });

  it.each([
    ['the reader', { body: { success: true, aborted: 'new-chat' } }, 'user'],
    ['something else', undefined, 'unknown'],
    ['something else, after a stop the server refused', { status: 500 }, 'unknown'],
  ])('tells a stop by %s', async (_who, answer, reason) => {
    let settle = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      settle = resolve;
    });
    routes['POST /api/agents/chat/abort'] = { ...answer, held };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    if (answer) {
      const button = screen.getByRole('button', { name: 'com_nav_stop_generating' });
      await act(async () => fireEvent.click(button));
    }
    const { body } = over(3000);
    routes['GET /api/agents/chat/status/new-chat'] = {
      body: { ...body, terminalOutcome: { ...body.terminalOutcome, status: 'aborted' } },
    };
    act(() => void chat.open(id));
    await act(async () => settle());
    await ready(chat);
    await waitFor(() => expect(turns()).toHaveLength(2), { timeout: 4000 });
    expect(turns()[1]).toMatchObject({ phase: 'stopped', reason, left: true });
  });

  it('tells of one at the output limit what it tells in an open chat', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(step, delta('North'));
    const { body } = over(3000);
    routes['GET /api/agents/chat/status/new-chat'] = {
      body: { ...body, terminalOutcome: { ...body.terminalOutcome, completedAt: 8000 } },
    };
    const { responseMessage } = final('new-chat', {
      finish_reason: 'length',
      content: [
        { type: 'tool_call', tool_call: { id: 'one', name: 'search', args: SECRET } },
        { type: 'text', text: SECRET },
      ],
    });
    routes['GET /api/messages/new-chat/answer-2'] = { body: [responseMessage] };
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(turns()).toHaveLength(2), { timeout: 4000 });
    expect(turns()[1]).toEqual({
      type: 'turn',
      phase: 'finished',
      reason: 'output_limit',
      conversationId: 'new-chat',
      turnId: 'new-chat:3000',
      resumed: false,
      left: true,
      responseId: 'answer-2',
      tools: ['search'],
      durationMs: 5000,
      firstTextMs: expect.any(Number),
    });
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('tells how it ended when a newer turn already runs there', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    routes['GET /api/agents/chat/status/new-chat'] = { body: { active: true, createdAt: 4000 } };
    routes['GET /api/messages/new-chat/answer-2'] = { body: [final('new-chat').responseMessage] };
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(turns()).toHaveLength(2), { timeout: 4000 });
    expect(turns()[1]).toMatchObject({ phase: 'finished', responseId: 'answer-2', left: true });
  });

  it('is not asked about for a host that does not listen', async () => {
    const chat = create();
    const quiet = (onEvent?: (event: ChatPanelEvent) => void) => (
      <ChatPanel
        baseUrl="https://chat.example"
        headers={() => ({})}
        sessionKey="reader"
        chat={chat}
        onEvent={onEvent}
      />
    );
    const view = render(quiet());
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    const status = () => server.calls.filter(({ route }) => route.endsWith('status/new-chat'));
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(status()).toHaveLength(0);
    view.rerender(quiet(listen));
    await waitFor(() => expect(status()).toHaveLength(1), { timeout: 4000 });
  });

  it('is told once when a new panel joins it again', async () => {
    const chat = create();
    const view = render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    view.unmount();
    routes['GET /api/messages/new-chat'] = { body: [asked('new-chat')] };
    routes['GET /api/agents/chat/status/new-chat'] = {
      body: { active: true, streamId: 'new-chat', createdAt: 3000, status: 'running' },
    };
    render(panel(chat));
    await waitFor(() => expect(Stream.opened.length).toBeGreaterThan(1));
    await write({ sync: true, resumeState: { aggregatedContent: [] } });
    await write(final('new-chat'));
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]).toMatchObject({ phase: 'finished', resumed: true, left: false });
    expect(turns()[1]).not.toHaveProperty('durationMs', expect.any(Number));
  });

  it('names a turn left after the server started it, before it was known to run', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    /* The stream is connected, and has said nothing yet. */
    await write();
    routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(turns()).toHaveLength(2), { timeout: 4000 });
    expect(turns()).toMatchObject([
      { phase: 'unconfirmed', conversationId: null, turnId: 'new-chat:3000' },
      { phase: 'finished', conversationId: 'new-chat', turnId: 'new-chat:3000', left: true },
    ]);
  });

  it('leaves a turn unconfirmed when the chat is left before the server answers', async () => {
    let answer: () => void = () => undefined;
    routes['POST /api/agents/chat/openAI'] = {
      ...start('new-chat'),
      held: new Promise((resolve) => (answer = resolve)),
    };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const sent = chat.send(SECRET);
    await waitFor(() => expect(server.calls.some(({ body }) => body?.text === SECRET)).toBe(true));
    act(() => void chat.open(id));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'unconfirmed' });
    answer();
    await ready(chat);
    expect(events).toMatchObject([
      { type: 'turn', phase: 'unconfirmed', origin: 'host', conversationId: null },
      { type: 'conversation', reason: 'opened' },
    ]);
  });

  it('asks nothing of the next account', async () => {
    const chat = create();
    const view = render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    view.rerender(panel(chat, listen, 'another'));
    await ready(chat);
    const before = events.length;
    jest.useFakeTimers();
    await act(async () => void (await jest.advanceTimersByTimeAsync(600000)));
    expect(
      server.calls.filter(({ route }) => route === 'GET /api/agents/chat/status/new-chat'),
    ).toEqual([]);
    expect(events).toHaveLength(before);
  });
});

describe('a turn the reader stops before it runs', () => {
  const stopped = {
    final: true,
    aborted: true,
    earlyAbort: true,
    conversation: null,
    responseMessage: null,
  };

  it.each([
    ['a new chat', null, { status: 404 }],
    ['a saved chat', id, { body: [prompt, reply] }],
  ])('gives its text back in %s, and is no failure', async (_where, conversationId, saved) => {
    const streamId = conversationId ?? 'new-chat';
    routes['POST /api/agents/chat/openAI'] = start(streamId);
    routes[`GET /api/messages/${streamId}`] = saved;
    const chat = create({ conversationId });
    render(panel(chat));
    await ready(chat);
    await ask();
    expect(field()).toHaveValue('');
    await write({ ...stopped, requestMessage: asked(streamId) });
    await ready(chat);
    expect(field()).toHaveValue(SECRET);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(turns()).toEqual([
      expect.objectContaining({
        phase: 'refused',
        code: 'stopped',
        conversationId,
        turnId: `${streamId}:3000`,
      }),
    ]);
  });

  it('answers the host that sent it, and opens an edited prompt again', async () => {
    routes['POST /api/agents/chat/openAI'] = start(id);
    const chat = create({ conversationId: id });
    render(panel(chat));
    await ready(chat);
    const sent = chat.send(SECRET);
    await opened();
    await write({ ...stopped, requestMessage: asked(id) });
    await expect(sent).resolves.toEqual({ accepted: false, code: 'stopped' });
    await ready(chat);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_edit' }));
    const editor = () => within(screen.getByRole('region', { name: 'com_ui_edit_message' }));
    fireEvent.change(editor().getByRole('textbox'), { target: { value: 'Which one?' } });
    fireEvent.click(editor().getByRole('button', { name: 'com_ui_update_rerun' }));
    await opened(2);
    await write({ ...stopped, requestMessage: asked(id) });
    await ready(chat);
    expect(editor().getByRole('textbox')).toHaveValue('Which one?');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a failure the reader can do something about', () => {
  const limited = { type: 'message_limit', max: 40, windowInMinutes: 1 };
  const refusals: [string, Answer, object, string][] = [
    ['a lost sign-in', { status: 401 }, { cause: 'sign_in' }, 'com_ui_chat_signed_out'],
    [
      'a reached limit',
      { status: 429, body: limited },
      { cause: 'limit', code: 'message_limit' },
      'com_ui_chat_limit_reached',
    ],
    ['a limit without a name', { status: 429 }, { cause: 'limit' }, 'com_ui_chat_limit_reached'],
  ];

  it.each(refusals)('names %s of a message', async (_name, answer, told, notice) => {
    routes['POST /api/agents/chat/openAI'] = answer;
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(notice);
    expect(field()).toHaveValue('Hello');
    expect(events).toMatchObject([{ type: 'turn', phase: 'refused', ...told }]);
    const { cause } = { cause: undefined, ...told };
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', cause });

    routes['POST /api/agents/chat/openAI'] = start('new-chat');
    submit();
    await opened();
    await write(runs('new-chat'));
    expect(chat.getSnapshot()).not.toHaveProperty('cause');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(refusals)('names %s to the host that sent the turn', async (_name, answer, told) => {
    routes['POST /api/agents/chat/openAI'] = answer;
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const { cause } = { cause: undefined, ...told };
    await act(async () => {
      await expect(chat.send('Hello')).resolves.toEqual({
        accepted: false,
        code: 'refused',
        cause,
      });
    });
  });

  it.each(refusals)(
    'names %s of a chat that does not open',
    async (_name, answer, told, notice) => {
      routes[`GET /api/messages/${id}`] = answer;
      const chat = create();
      render(panel(chat));
      let result: unknown;
      act(() => void chat.open(id).then((settled) => (result = settled)));
      expect(await screen.findByRole('alert', {}, { timeout: 10_000 })).toHaveTextContent(notice);
      const { cause } = { cause: undefined, ...told };
      expect(result).toEqual({ opened: false, conversationId: id, code: 'unavailable', cause });
      expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: 'unavailable', cause });

      routes[`GET /api/messages/${id}`] = { body: [prompt, reply] };
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      await ready(chat);
      expect(chat.getSnapshot()).not.toHaveProperty('cause');
    },
    20_000,
  );

  it('names a limit the server found after it started the turn', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await opened();
    await act(async () => last().fail({ error: JSON.stringify({ type: 'token_balance' }) }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_limit_reached');
    expect(events).toMatchObject([{ phase: 'refused', code: 'token_balance', cause: 'limit' }]);
  });

  it('names a sign-in lost while a new reply is asked for, in place of the retry notice', async () => {
    routes['POST /api/agents/chat/openAI'] = { status: 401 };
    const chat = create({ conversationId: id });
    render(panel(chat));
    const row = await screen.findByText('North led.');
    await ready(chat);
    expect(row).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_regenerate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_signed_out');
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeVisible();
  });

  it('names one of an edited prompt in its editor', async () => {
    routes['POST /api/agents/chat/openAI'] = { status: 429 };
    const chat = create({ conversationId: id });
    render(panel(chat));
    await screen.findByText('North led.');
    await ready(chat);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_edit' }));
    const editor = () => screen.getByRole('region', { name: 'com_ui_edit_message' });
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_rerun' }));
    await waitFor(() =>
      expect(within(editor()).getByRole('alert')).toHaveTextContent('com_ui_chat_limit_reached'),
    );
  });

  it('names a sign-in lost while a reply streams, until the reader caught up', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await opened();
    await write(runs('new-chat'));
    last().status = 401;
    await act(async () => void last().dispatchEvent(new Event('error')));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_signed_out');
    expect(chat.getSnapshot()).toMatchObject({ cause: 'sign_in' });
    expect(field()).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(chat.getSnapshot()).not.toHaveProperty('cause');
  });

  it('gives no cause for any other refusal', async () => {
    routes['POST /api/agents/chat/openAI'] = {
      status: 400,
      body: { type: 'illegal_model_request' },
    };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
    expect(events[0]).not.toHaveProperty('cause');
    expect(chat.getSnapshot()).not.toHaveProperty('cause');
  });
});

describe('what a failed turn tells the reader', () => {
  it('leaves a refused message to the composer alone', async () => {
    routes['POST /api/agents/chat/openAI'] = { status: 400 };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type(SECRET);
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('offers to catch up with a reply whose connection dropped', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => void last().dispatchEvent(new Event('error')));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_connection_lost');
    routes['GET /api/agents/chat/status/new-chat'] = {
      body: { active: true, streamId: 'new-chat', createdAt: 3000, status: 'running' },
    };
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await opened(2);
    await write(final('new-chat'));
    await waitFor(() => expect(brief()).toEqual(['accepted send', 'finished']));
    expect(turns()[1]).toMatchObject({ resumed: false, left: false });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for the new reply again', async () => {
    routes['POST /api/agents/chat/openAI'] = { status: 400 };
    const chat = create({ conversationId: id });
    render(panel(chat));
    await ready(chat);
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_regenerate' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('com_ui_chat_rerun_failed');
    routes['POST /api/agents/chat/openAI'] = start(id);
    fireEvent.click(within(document.body).getByRole('button', { name: 'com_ui_retry' }));
    await opened();
    expect(brief()).toEqual(['refused regenerate']);
    await write(runs(id));
    expect(brief()).toEqual(['refused regenerate', 'accepted regenerate']);
  });
});
