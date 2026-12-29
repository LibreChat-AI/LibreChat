/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Answer } from '../../../__fixtures__/server';
import {
  SECRET,
  ask,
  create,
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
  submit,
  type,
  write,
} from '../../../__fixtures__/turns';

const harness = setupTurnsHarness();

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

  it('returns the text when a new chat starts with a streamed limit refusal', async () => {
    const body =
      'event: error\ndata: ' + JSON.stringify({ text: JSON.stringify(limited) }) + '\n\n';
    harness.routes['POST /api/agents/chat/openAI'] = { body };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_limit_reached');
    expect(field()).toHaveValue('Hello');
  });

  it('does not present a timeout as a definite refusal to the host', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = { status: 408 };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await act(async () => {
      await expect(chat.send('Hello')).resolves.toEqual({ accepted: false, code: 'unconfirmed' });
    });
  });

  it.each(refusals)('names %s of a message', async (_name, answer, told, notice) => {
    harness.routes['POST /api/agents/chat/openAI'] = answer;
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(notice);
    expect(field()).toHaveValue('Hello');
    expect(harness.events).toMatchObject([{ type: 'turn', phase: 'refused', ...told }]);
    const { cause } = { cause: undefined, ...told };
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', cause });

    harness.routes['POST /api/agents/chat/openAI'] = start('new-chat');
    submit();
    await opened();
    await write(runs('new-chat'));
    expect(chat.getSnapshot()).not.toHaveProperty('cause');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(refusals)('names %s to the host that sent the turn', async (_name, answer, told) => {
    harness.routes['POST /api/agents/chat/openAI'] = answer;
    const chat = create();
    render(harness.panel(chat));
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
      harness.routes[`GET /api/messages/${id}`] = answer;
      const chat = create();
      render(harness.panel(chat));
      let result: unknown;
      act(() => void chat.open(id).then((settled) => (result = settled)));
      expect(await screen.findByRole('alert', {}, { timeout: 10_000 })).toHaveTextContent(notice);
      const { cause } = { cause: undefined, ...told };
      expect(result).toEqual({ opened: false, conversationId: id, code: 'unavailable', cause });
      expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: 'unavailable', cause });

      harness.routes[`GET /api/messages/${id}`] = { body: [prompt, reply] };
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      await ready(chat);
      expect(chat.getSnapshot()).not.toHaveProperty('cause');
    },
    20_000,
  );

  it('names a limit the server found after it started the turn', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await opened();
    await act(async () => last().fail({ error: JSON.stringify({ type: 'token_balance' }) }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_limit_reached');
    expect(harness.events).toMatchObject([
      { phase: 'refused', code: 'token_balance', cause: 'limit' },
    ]);
  });

  it('names a sign-in lost while a new reply is asked for, in place of the retry notice', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = { status: 401 };
    const chat = create({ conversationId: id });
    render(harness.panel(chat));
    const row = await screen.findByText('North led.');
    await ready(chat);
    expect(row).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_regenerate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_signed_out');
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeVisible();
  });

  it('names one of an edited prompt in its editor', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = { status: 429 };
    const chat = create({ conversationId: id });
    render(harness.panel(chat));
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
    render(harness.panel(chat));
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
    harness.routes['POST /api/agents/chat/openAI'] = {
      status: 400,
      body: { type: 'illegal_model_request' },
    };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
    expect(harness.events[0]).not.toHaveProperty('cause');
    expect(chat.getSnapshot()).not.toHaveProperty('cause');
  });
});

describe('what a failed turn tells the reader', () => {
  it('leaves a refused message to the composer alone', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = { status: 400 };
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    type(SECRET);
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('offers to catch up with a reply whose connection dropped', async () => {
    const chat = create();
    render(harness.panel(chat));
    await ready(chat);
    await ask();
    await write(runs('new-chat'));
    await act(async () => void last().dispatchEvent(new Event('error')));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_connection_lost');
    harness.routes['GET /api/agents/chat/status/new-chat'] = {
      body: { active: true, streamId: 'new-chat', createdAt: 3000, status: 'running' },
    };
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await opened(2);
    await write(final('new-chat'));
    await waitFor(() => expect(harness.brief()).toEqual(['accepted send', 'finished']));
    expect(harness.turns()[1]).toMatchObject({ resumed: false, left: false });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for the new reply again', async () => {
    harness.routes['POST /api/agents/chat/openAI'] = { status: 400 };
    const chat = create({ conversationId: id });
    render(harness.panel(chat));
    await ready(chat);
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_regenerate' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('com_ui_chat_rerun_failed');
    harness.routes['POST /api/agents/chat/openAI'] = start(id);
    fireEvent.click(within(document.body).getByRole('button', { name: 'com_ui_retry' }));
    await opened();
    expect(harness.brief()).toEqual(['refused regenerate']);
    await write(runs(id));
    expect(harness.brief()).toEqual(['refused regenerate', 'accepted regenerate']);
  });
});
