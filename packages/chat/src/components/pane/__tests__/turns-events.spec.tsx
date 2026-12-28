/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  SECRET,
  analyst,
  ask,
  asked,
  create,
  delta,
  field,
  final,
  id,
  last,
  opened,
  prompt,
  ready,
  reply,
  runs,
  setupTurnsHarness,
  start,
  step,
  submit,
  target,
  type,
  write,
} from '../../../__fixtures__/turns';

const harness = setupTurnsHarness();

describe('turn events', () => {
  it('tell a turn from its start to its end, by the same id and without its text', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    expect(harness.events).toEqual([]);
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
    await waitFor(() => expect(harness.events).toHaveLength(3));
    expect(harness.events).toEqual([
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
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
  });

  it('time the first text of the answer, past the reasoning and tool calls before it', async () => {
    const now = jest.spyOn(Date, 'now');
    const at = (ms: number) => now.mockReturnValue(1_000_000 + ms);
    at(0);
    const chat = create();
    render(harness.panel(chat));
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
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({ firstTextMs: 1500, durationMs: 3000 });
    now.mockRestore();
  });

  it.each<[string, object, object, boolean]>([
    ['came whole', {}, {}, true],
    ['was only reasoning', { text: '', content: [{ type: 'think', think: SECRET }] }, {}, false],
    ['failed', { error: true, text: SECRET }, {}, false],
  ])('time the text of a reply that %s', async (_how, fields, frame, timed) => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(final('new-chat', fields, frame));
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    const [, told] = harness.turns();
    expect('firstTextMs' in told && told.firstTextMs !== undefined).toBe(timed);
  });

  it('say where the text of a message came from', async () => {
    const chat = create();
    render(harness.panel(chat));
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
    expect(harness.turns()).toMatchObject([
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
      harness.routes['POST /api/agents/chat/openAI'] = answer;
      const chat = create();
      render(harness.panel(chat));
      await ready(chat);
      type(SECRET);
      submit();
      if (frame) {
        await opened();
        await act(async () => last().fail(frame));
      }
      await waitFor(() => expect(harness.events).toHaveLength(1));
      expect(harness.events).toMatchObject([
        { type: 'turn', phase: 'refused', conversationId: null },
      ]);
      expect('code' in harness.events[0] ? harness.events[0].code : undefined).toBe(code);
      expect(JSON.stringify(harness.events)).not.toContain(SECRET);
    },
  );

  it('say nothing of a turn that was never sent', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await chat.send('  ');
    harness.routes['GET /api/agents'] = { body: { data: [] } };
    harness.routes['GET /api/agents/gone'] = { status: 404 };
    await expect(
      chat.send('Hello', { target: { endpoint: 'agents', agentId: 'gone' } }),
    ).resolves.toEqual({ accepted: false, code: 'target_unavailable' });
    expect(harness.turns()).toEqual([]);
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
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await write(final('new-chat', fields, frame));
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({ ...ending, left: false, turnId: 'new-chat:3000' });
    const [, told] = harness.turns();
    expect('reason' in told).toBe('reason' in ending);
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
  });

  const stop = () =>
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));

  it('tell a reply the reader stopped from one that ended otherwise', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await write(final('new-chat', { unfinished: true }, { aborted: true }));
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({ phase: 'stopped', reason: 'user' });
  });

  it('do not blame the reader for a stop the server refused', async () => {
    harness.routes['POST /api/agents/chat/abort'] = { status: 500 };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await waitFor(() =>
      expect(
        harness.server.calls.some(({ route }) => route === 'POST /api/agents/chat/abort'),
      ).toBe(true),
    );
    await act(async () => undefined);
    await write(final('new-chat', { unfinished: true }));
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({ phase: 'stopped', reason: 'unknown' });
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
    harness.routes['POST /api/agents/chat/abort'] = { ...answer, held };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => stop());
    await write(final('new-chat', { unfinished: true }, { aborted: true }));
    expect(harness.brief()).toEqual(['accepted send']);
    await act(async () => settle());
    await waitFor(() => expect(harness.turns()).toHaveLength(2));
    expect(harness.turns()[1]).toMatchObject({
      phase: 'stopped',
      reason,
      conversationId: 'new-chat',
    });
  });

  it('tell an error that ends a running reply', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => last().fail({ error: true, text: '{"type":"model_stream_closed"}' }));
    await waitFor(() => expect(harness.brief()).toEqual(['accepted send', 'failed']));
  });

  it('name an edited prompt, a new reply and a continued one', async () => {
    const written = {
      ...reply,
      endpoint: 'agents',
      model: 'agent_analyst',
      finish_reason: 'length',
    };
    harness.routes['GET /api/agents/agent_analyst'] = {
      body: { id: 'agent_analyst', name: 'Analyst' },
    };
    harness.routes['POST /api/agents/chat/agents'] = start(id);
    harness.routes[`GET /api/messages/${id}`] = { body: [prompt, written] };
    const chat = create({ conversationId: id });
    chat.select(analyst);
    render(harness.panel(chat));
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
    expect(harness.brief()).toEqual(['refused regenerate', 'refused continue', 'refused edit']);
    expect(harness.turns().some((event) => 'draft' in event)).toBe(false);
    expect(harness.turns().map((event) => 'replacesId' in event && event.replacesId)).toEqual([
      reply.messageId,
      false,
      false,
    ]);
  });

  it('reach the host before its promise, and the next one after a listener that throws', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const chat = create();
    render(
      harness.panel(chat, (event) => {
        harness.listen(event);
        throw new Error('the host failed');
      }),
    );
    await ready(chat);
    const seen = chat.send(SECRET).then(() => harness.events.length);
    await opened();
    await write(runs('new-chat'), final('new-chat'));
    await expect(seen).resolves.toBeGreaterThanOrEqual(2);
    expect(harness.events.map((event) => event.type)).toEqual(['conversation', 'turn', 'turn']);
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
    harness.routes['POST /api/agents/chat/openAI'] = start(streamId);
    harness.routes[`GET /api/messages/${streamId}`] = saved;
    const chat = create({ conversationId });
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    expect(field()).toHaveValue('');
    await write({ ...stopped, requestMessage: asked(streamId) });
    await ready(chat);
    expect(field()).toHaveValue(SECRET);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.turns()).toEqual([
      expect.objectContaining({
        phase: 'refused',
        code: 'stopped',
        conversationId,
        turnId: `${streamId}:3000`,
      }),
    ]);
  });

  it('answers the host that sent it, and opens an edited prompt again', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = start(id);
    const chat = create({ conversationId: id });
    render(harness.panel(chat));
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
