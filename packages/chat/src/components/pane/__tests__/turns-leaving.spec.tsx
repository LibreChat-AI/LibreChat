/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatPanelEvent } from '../events';
import {
  SECRET,
  ask,
  asked,
  create,
  delta,
  final,
  id,
  ready,
  runs,
  setupTurnsHarness,
  start,
  step,
  write,
} from '../../../__fixtures__/turns';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanel } from '../Panel';

const harness = setupTurnsHarness();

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
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    harness.routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(harness.turns()).toHaveLength(2), { timeout: 4000 });
    expect(harness.turns()[1]).toEqual({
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
    harness.routes['POST /api/agents/chat/abort'] = { ...answer, held };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    if (answer) {
      const button = screen.getByRole('button', { name: 'com_nav_stop_generating' });
      await act(async () => fireEvent.click(button));
    }
    const { body } = over(3000);
    harness.routes['GET /api/agents/chat/status/new-chat'] = {
      body: { ...body, terminalOutcome: { ...body.terminalOutcome, status: 'aborted' } },
    };
    act(() => void chat.open(id));
    await act(async () => settle());
    await ready(chat);
    await waitFor(() => expect(harness.turns()).toHaveLength(2), { timeout: 4000 });
    expect(harness.turns()[1]).toMatchObject({ phase: 'stopped', reason, left: true });
  });

  it('tells of one at the output limit what it tells in an open chat', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(step, delta('North'));
    const { body } = over(3000);
    harness.routes['GET /api/agents/chat/status/new-chat'] = {
      body: { ...body, terminalOutcome: { ...body.terminalOutcome, completedAt: 8000 } },
    };
    const { responseMessage } = final('new-chat', {
      finish_reason: 'length',
      content: [
        { type: 'tool_call', tool_call: { id: 'one', name: 'search', args: SECRET } },
        { type: 'text', text: SECRET },
      ],
    });
    harness.routes['GET /api/messages/new-chat/answer-2'] = { body: [responseMessage] };
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(harness.turns()).toHaveLength(2), { timeout: 4000 });
    expect(harness.turns()[1]).toEqual({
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
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
  });

  it('tells how it ended when a newer turn already runs there', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    harness.routes['GET /api/agents/chat/status/new-chat'] = {
      body: { active: true, createdAt: 4000 },
    };
    harness.routes['GET /api/messages/new-chat/answer-2'] = {
      body: [final('new-chat').responseMessage],
    };
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(harness.turns()).toHaveLength(2), { timeout: 4000 });
    expect(harness.turns()[1]).toMatchObject({
      phase: 'finished',
      responseId: 'answer-2',
      left: true,
    });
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
    harness.routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    const status = () =>
      harness.server.calls.filter(({ route }) => route.endsWith('status/new-chat'));
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(status()).toHaveLength(0);
    view.rerender(quiet(harness.listen));
    await waitFor(() => expect(status()).toHaveLength(1), { timeout: 4000 });
  }, 20_000);

  it('is told once when a new panel joins it again', async () => {
    const chat = create();
    const view = render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    view.unmount();
    harness.routes['GET /api/messages/new-chat'] = { body: [asked('new-chat')] };
    harness.routes['GET /api/agents/chat/status/new-chat'] = {
      body: { active: true, streamId: 'new-chat', createdAt: 3000, status: 'running' },
    };
    render(harness.panel(chat));
    await waitFor(() => expect(Stream.opened.length).toBeGreaterThan(1));
    await write({ sync: true, resumeState: { aggregatedContent: [] } });
    await write(final('new-chat'));
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({ phase: 'finished', resumed: true, left: false });
    expect(harness.turns()[1]).not.toHaveProperty('durationMs', expect.any(Number));
  });

  it('names a turn left after the server started it, before it was known to run', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    /* The stream is connected, and has said nothing yet. */
    await write();
    harness.routes['GET /api/agents/chat/status/new-chat'] = over(3000);
    act(() => void chat.open(id));
    await ready(chat);
    await waitFor(() => expect(harness.turns()).toHaveLength(2), { timeout: 4000 });
    expect(harness.turns()).toMatchObject([
      { phase: 'unconfirmed', conversationId: null, turnId: 'new-chat:3000' },
      { phase: 'finished', conversationId: 'new-chat', turnId: 'new-chat:3000', left: true },
    ]);
  });

  it('leaves a turn unconfirmed when the chat is left before the server answers', async () => {
    let answer: () => void = () => undefined;
    harness.routes['POST /api/agents/chat/openAI'] = {
      ...start('new-chat'),
      held: new Promise((resolve) => (answer = resolve)),
    };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    const sent = chat.send(SECRET);
    await waitFor(() =>
      expect(harness.server.calls.some(({ body }) => body?.text === SECRET)).toBe(true),
    );
    act(() => void chat.open(id));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'unconfirmed' });
    answer();
    await ready(chat);
    expect(harness.events).toMatchObject([
      { type: 'turn', phase: 'unconfirmed', origin: 'host', conversationId: null },
      { type: 'conversation', reason: 'opened' },
    ]);
  });

  it('asks nothing of the next account', async () => {
    const chat = create();
    const view = render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    view.rerender(harness.panel(chat, harness.listen, 'another'));
    await ready(chat);
    const before = harness.events.length;
    jest.useFakeTimers();
    await act(async () => void (await jest.advanceTimersByTimeAsync(600000)));
    expect(
      harness.server.calls.filter(({ route }) => route === 'GET /api/agents/chat/status/new-chat'),
    ).toEqual([]);
    expect(harness.events).toHaveLength(before);
  });
});
