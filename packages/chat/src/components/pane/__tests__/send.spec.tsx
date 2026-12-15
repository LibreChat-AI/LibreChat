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
import { ChatPanelComposer } from '../../panel/Composer';
import { ChatPanelMessages } from '../../panel/Messages';
import { ChatPanelLanding } from '../../panel/Landing';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanelThread } from '../../panel/Thread';
import { createChatController } from '../controller';
import { serve } from '../../../__fixtures__/server';
import { ChatPanelRoot } from '../../panel/Root';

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
const started = (conversationId: string): Answer => ({
  body: {
    streamId: conversationId,
    conversationId,
    generationCreatedAt: 3000,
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
    'POST /api/agents/chat/openAI': started('new-chat'),
    'POST /api/agents/chat/agents': started('new-chat'),
  };
  server = serve(routes);
});
afterEach(() => server.close());

const panel = (chat: ChatController, sessionKey = 'reader'): ReactElement => (
  <StrictMode>
    <ChatPanelRoot
      baseUrl="https://chat.example"
      headers={() => ({})}
      sessionKey={sessionKey}
      chat={chat}
      onEvent={(event) => void events.push(event)}
    >
      <ChatPanelThread>
        <ChatPanelLanding>
          <button type="button" onClick={() => chat.setDraft('Which region led?')}>
            Regions
          </button>
        </ChatPanelLanding>
        <ChatPanelMessages />
        <ChatPanelComposer />
      </ChatPanelThread>
    </ChatPanelRoot>
  </StrictMode>
);
const create = (options?: ChatControllerOptions) =>
  createChatController({ defaultTarget: target, ...options });
const sends = () => server.calls.filter(({ route }) => /^POST \/api\/agents\/chat\//.test(route));
const field = () => screen.getByRole('textbox');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
const ready = (chat: ChatController) =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );
const frames = async (...written: object[]) => {
  await waitFor(() => expect(Stream.opened.length).toBeGreaterThan(0));
  await act(async () => Stream.opened[Stream.opened.length - 1].write(...written));
};
const runs = (conversationId: string, text: string) => ({
  created: true,
  message: { ...prompt, messageId: 'asked', conversationId, text },
  turn: { responseMessageId: 'answer-2' },
});
/** A promise the test settles. */
function gate() {
  let open: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open };
}

describe('a turn the host sends', () => {
  it('waits for a panel, goes out once, and settles while the reply still runs', async () => {
    const chat = create();
    const sent = chat.send('Hello');
    expect(sends()).toHaveLength(0);
    render(panel(chat));
    await frames(runs('new-chat', 'Hello'));
    await expect(sent).resolves.toEqual({ accepted: true, conversationId: 'new-chat' });
    expect(chat.getSnapshot()).toMatchObject({ conversationId: 'new-chat', status: 'running' });
    expect(sends()).toHaveLength(1);
    expect(sends()[0].body).toMatchObject({ ...target, text: 'Hello' });
    expect(events).toEqual([
      {
        type: 'conversation',
        reason: 'created',
        conversationId: 'new-chat',
        previousId: null,
        origin: 'host',
        turnId: 'new-chat:3000',
      },
      {
        type: 'turn',
        phase: 'accepted',
        trigger: 'send',
        origin: 'host',
        draft: 'set',
        target,
        conversationId: 'new-chat',
        turnId: 'new-chat:3000',
      },
    ]);
  });

  it('opens the chat it is for, and goes under its last reply once that has loaded', async () => {
    const { held, open } = gate();
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply], held };
    routes['POST /api/agents/chat/openAI'] = started(id);
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const sent = chat.send('And then?', { conversationId: id });
    await act(async () => undefined);
    expect(chat.getSnapshot()).toMatchObject({ conversationId: id, status: 'loading' });
    expect(sends()).toHaveLength(0);
    open();
    await frames(runs(id, 'And then?'));
    await expect(sent).resolves.toEqual({ accepted: true, conversationId: id });
    expect(sends()).toHaveLength(1);
    expect(sends()[0].body).toMatchObject({ conversationId: id, parentMessageId: 'answer' });
  });

  it('goes to the target it names', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    void chat.send('Hello', { target: analyst });
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      route: 'POST /api/agents/chat/agents',
      body: { agent_id: 'agent_analyst' },
    });
    expect(chat.getSnapshot().target).toEqual(analyst);
  });

  it('never goes to another target when the one it names is gone', async () => {
    routes['GET /api/agents'] = { body: { data: [] } };
    routes['GET /api/agents/agent_analyst'] = { status: 404 };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const sent = chat.send('Hello', { target: analyst });
    await expect(sent).resolves.toEqual({ accepted: false, code: 'target_unavailable' });
    expect(sends()).toHaveLength(0);
    expect(chat.getSnapshot().target).toEqual(target);
  });

  it('never lands in a chat opened after it', async () => {
    const { held, open } = gate();
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply], held };
    const chat = create();
    render(panel(chat));
    const sent = chat.send('And then?', { conversationId: id });
    act(() => void chat.open(null));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'superseded' });
    open();
    await ready(chat);
    expect(sends()).toHaveLength(0);
  });

  it('is refused while another runs, and works again once that one ended', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const first = chat.send('One');
    await expect(chat.send('Two')).resolves.toEqual({ accepted: false, code: 'busy' });
    await frames(runs('new-chat', 'One'));
    await first;
    await expect(chat.send('Two')).resolves.toEqual({ accepted: false, code: 'busy' });
    const asked = { ...prompt, messageId: 'asked', conversationId: 'new-chat', text: 'One' };
    const answer = { ...reply, messageId: 'answer-2', parentMessageId: 'asked' };
    routes['GET /api/messages/new-chat'] = {
      body: [asked, { ...answer, conversationId: 'new-chat' }],
    };
    /* Sent from the first moment the chat says it is ready. */
    let next: ReturnType<ChatController['send']> | undefined;
    chat.subscribe(() => {
      if (!next && chat.getSnapshot().status === 'ready') {
        next = chat.send('Two');
      }
    });
    await frames({
      final: true,
      conversation: { conversationId: 'new-chat' },
      requestMessage: asked,
      responseMessage: answer,
    });
    await waitFor(() => expect(sends()).toHaveLength(2));
    expect(sends()[1].body).toMatchObject({ parentMessageId: 'answer-2', text: 'Two' });
    await frames(runs('new-chat', 'Two'));
    await expect(next).resolves.toEqual({ accepted: true, conversationId: 'new-chat' });
  });

  it.each([
    [400, analyst, 'refused'],
    [404, target, 'refused'],
    [404, analyst, 'target_unavailable'],
    [502, analyst, 'unconfirmed'],
  ])('reports a start answered with %i', async (status, to, code) => {
    const text = 'The reader was typing this';
    routes['POST /api/agents/chat/openAI'] = { status };
    routes['POST /api/agents/chat/agents'] = { status };
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type(text);
    await expect(chat.send('Hello', { target: to })).resolves.toEqual({ accepted: false, code });
    expect(field()).toHaveValue(text);
  });

  it('reports an agent the server found gone after starting the turn', async () => {
    const chat = create({ target: analyst });
    render(panel(chat));
    await ready(chat);
    const sent = chat.send('Hello');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => Stream.opened[0].fail({ code: 'agent_not_found' }));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'target_unavailable' });
    expect(chat.getSnapshot().conversationId).toBeNull();
  });

  it('is unconfirmed when the connection drops before the reply begins', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const sent = chat.send('Hello');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => void Stream.opened[0].dispatchEvent(new Event('error')));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'unconfirmed' });
  });

  it('is refused at once when the server follows a newer turn instead', async () => {
    routes['POST /api/agents/chat/openAI'] = {
      body: {
        streamId: id,
        conversationId: id,
        generationCreatedAt: 4000,
        generationProtocolVersion: 2,
        status: 'replaced',
      },
    };
    const chat = create({ conversationId: id });
    render(panel(chat));
    await ready(chat);
    routes[`GET /api/agents/chat/status/${id}`] = {
      body: { active: true, streamId: id, createdAt: 4000, status: 'running' },
    };
    const sent = chat.send('And then?');
    await expect(sent).resolves.toEqual({ accepted: false, code: 'refused' });
    expect(chat.getSnapshot().status).toBe('running');
  });

  it('is unconfirmed when the panel goes before the server answers', async () => {
    const { held, open } = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('new-chat'), held };
    const chat = create();
    const view = render(panel(chat));
    const sent = chat.send('Hello');
    await waitFor(() => expect(sends()).toHaveLength(1));
    view.unmount();
    await expect(sent).resolves.toEqual({ accepted: false, code: 'unconfirmed' });
    open();
    render(panel(chat));
    await ready(chat);
    expect(sends()).toHaveLength(1);
  });

  it('says why nothing was sent', async () => {
    routes['GET /api/messages/gone'] = { status: 404 };
    const none = createChatController();
    render(panel(none));
    await expect(none.send('  ')).resolves.toEqual({ accepted: false, code: 'empty' });
    await expect(none.send('Hello')).resolves.toEqual({ accepted: false, code: 'no_target' });
    await expect(none.send('Hello', { conversationId: 'gone' })).resolves.toEqual({
      accepted: false,
      code: 'load_failed',
    });
    expect(sends()).toHaveLength(0);
  });

  it('waits for another account to be told it is closed', async () => {
    const chat = create();
    const view = render(panel(chat));
    view.unmount();
    const sent = chat.send('Hello');
    render(panel(chat, 'another'));
    await expect(sent).resolves.toEqual({ accepted: false, code: 'closed' });
    await ready(chat);
    expect(sends()).toHaveLength(0);
  });
});

describe('the composer', () => {
  it('takes a draft and the focus from the host, also before it is there', async () => {
    const chat = create();
    chat.setDraft('Prefilled');
    chat.focus();
    render(panel(chat));
    expect(field()).toHaveValue('Prefilled');
    expect(field()).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Regions' }));
    expect(field()).toHaveValue('Which region led?');
    act(() => field().blur());
    act(() => chat.focus());
    expect(field()).toHaveFocus();
  });

  it('shows the landing until the first turn', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await frames(runs('new-chat', 'Hello'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Regions' })).toBeNull());
    expect(field()).toHaveValue('');
  });

  it('offers no second send of a turn the server took before the connection dropped', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => void Stream.opened[0].dispatchEvent(new Event('error')));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_connection_lost');
    expect(field()).toHaveValue('');
  });

  describe('when the connection drops before a turn it sent began', () => {
    const drop = () => act(async () => void Stream.opened[0].dispatchEvent(new Event('error')));
    const retry = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    const told = () =>
      events.flatMap((event) => (event.type === 'turn' && 'trigger' in event ? event.phase : []));

    it.each([
      ['a new chat', undefined],
      ['a saved chat', id],
    ])('puts its text back once the server turns out not to have run it in %s', async (_, open) => {
      routes['POST /api/agents/chat/openAI'] = started(open ?? 'new-chat');
      if (!open) routes['GET /api/messages/new-chat'] = undefined;
      const chat = create();
      render(panel(chat));
      if (open) act(() => void chat.open(open));
      await ready(chat);
      type('Hello');
      submit();
      await waitFor(() => expect(Stream.opened).toHaveLength(1));
      await drop();
      expect(field()).toHaveValue('');
      await retry();
      await waitFor(() => expect(field()).toHaveValue('Hello'));
      expect(screen.queryAllByTestId('message-body').map((body) => body.textContent)).not.toContain(
        'Hello',
      );
      expect(chat.getSnapshot().conversationId).toBe(open ?? null);
      expect(told()).toEqual(['unconfirmed']);
    });

    it('keeps its text stored until the server turns out to run it', async () => {
      const drafts = new Map<string, string>();
      const chat = create({
        drafts: {
          getItem: (key) => drafts.get(key) ?? null,
          setItem: (key, text) => void drafts.set(key, text),
          removeItem: (key) => void drafts.delete(key),
        },
      });
      render(panel(chat));
      await ready(chat);
      type('Hello');
      submit();
      await waitFor(() => expect(Stream.opened).toHaveLength(1));
      await drop();
      expect([...drafts.values()]).toEqual(['Hello']);
      routes['GET /api/agents/chat/status/new-chat'] = {
        body: { active: true, streamId: 'new-chat', createdAt: 3000, status: 'running' },
      };
      await retry();
      await waitFor(() => expect(Stream.opened).toHaveLength(2));
      await frames(runs('new-chat', 'Hello'));
      await waitFor(() => expect(chat.getSnapshot().conversationId).toBe('new-chat'));
      expect(field()).toHaveValue('');
      expect([...drafts.values()]).toEqual([]);
      expect(told()).toEqual(['unconfirmed']);
    });

    it('opens the editor again on an edit the server did not run', async () => {
      routes['POST /api/agents/chat/openAI'] = started(id);
      const chat = create();
      render(panel(chat));
      act(() => void chat.open(id));
      await ready(chat);
      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_edit' }));
      const editor = () => screen.getByRole('region', { name: 'com_ui_edit_message' });
      fireEvent.change(within(editor()).getByRole('textbox'), {
        target: { value: 'Which region shrank?' },
      });
      fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_update_rerun' }));
      await waitFor(() => expect(Stream.opened).toHaveLength(1));
      await drop();
      expect(screen.queryByRole('region', { name: 'com_ui_edit_message' })).toBeNull();
      await retry();
      await waitFor(() =>
        expect(within(editor()).getByRole('textbox')).toHaveValue('Which region shrank?'),
      );
    });
  });

  it('names a first turn that failed before it began once the server has saved it', async () => {
    const chat = create();
    render(panel(chat));
    await ready(chat);
    const asked = { ...prompt, messageId: 'asked', conversationId: 'new-chat', text: 'Hello' };
    routes['GET /api/messages/new-chat'] = {
      body: [
        asked,
        { ...reply, conversationId: 'new-chat', parentMessageId: 'asked', error: true, text: 'No' },
      ],
    };
    type('Hello');
    submit();
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => Stream.opened[0].fail({ error: 'No' }));
    await waitFor(() => expect(chat.getSnapshot().conversationId).toBe('new-chat'));
    await waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ reason: 'created', conversationId: 'new-chat' }),
      ),
    );
  });

  it('puts back the text of a turn the server refused after starting it', async () => {
    const chat = create({ target: analyst });
    render(panel(chat));
    await ready(chat);
    type('Hello');
    submit();
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => Stream.opened[0].fail({ code: 'agent_not_found' }));
    await waitFor(() => expect(field()).toHaveValue('Hello'));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
  });

  it('keeps text set while a chat still loads, when there is no field to type in', async () => {
    let load = () => {};
    const held = new Promise<void>((resolve) => (load = resolve));
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply], held };
    const chat = create();
    render(panel(chat));
    act(() => void chat.open(id));
    expect(screen.queryByRole('textbox')).toBeNull();
    act(() => chat.setDraft('While it loads'));
    await act(async () => load());
    await ready(chat);
    expect(await screen.findByText('North led.')).toBeVisible();
    expect(field()).toHaveValue('While it loads');
  });

  it('keeps unsent text across panels, and each chat its own', async () => {
    const chat = create();
    const view = render(panel(chat));
    await ready(chat);
    type('For a new chat');
    view.unmount();
    render(panel(chat));
    expect(field()).toHaveValue('For a new chat');
  });

  it('gives a chat back its text from the storage of the host', async () => {
    sessionStorage.clear();
    const chat = create({ drafts: sessionStorage });
    const view = render(panel(chat));
    await ready(chat);
    type('For a new chat');
    act(() => void chat.open(id));
    await ready(chat);
    expect(field()).toHaveValue('');
    type('For the saved one');
    view.unmount();
    /* As after a reload: another controller, and nothing but the storage. */
    const next = create({ drafts: sessionStorage, conversationId: id });
    render(panel(next));
    await ready(next);
    expect(field()).toHaveValue('For the saved one');
    act(() => void next.open(null));
    await ready(next);
    expect(field()).toHaveValue('For a new chat');
    submit();
    await frames(runs('new-chat', 'For a new chat'));
    await waitFor(() => expect(sessionStorage).toHaveLength(1));
    expect(sessionStorage.key(0)).toBe(`librechat:draft:v1:reader:${id}`);
  });
});
