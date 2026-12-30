/**
 * @jest-environment jsdom
 */
import { Profiler, StrictMode, useEffect } from 'react';
import { ContentTypes } from 'librechat-data-provider';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { Answer } from '../../../__fixtures__/server';
import type { ChatController } from '../controller';
import type { ChatPanelEvent } from '../events';
import type { ChatTarget } from '../target';
import { ChatPanelHeader, ChatPanelMain, ChatPanelNew } from '../../panel/Layout';
import { ChatPanelMessages } from '../../panel/Messages';
import { ChatPanelComposer } from '../../panel/Composer';
import { ChatPanelHistory } from '../../panel/History';
import { Stream } from '../../../__fixtures__/stream';
import { serve } from '../../../__fixtures__/server';
import { createChatController } from '../controller';
import { ChatPanelPicker } from '../../panel/Picker';
import { ChatPanelThread } from '../../panel/Thread';
import { ChatPanelRoot } from '../../panel/Root';
import { ChatPanelLink } from '../../panel/Link';
import { ChatPanel } from '../Panel';

const agent = { id: 'agent_analyst', name: 'Sales analyst' };
const prompt: TMessage = {
  messageId: 'prompt',
  conversationId: 'saved-chat',
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Which region led?',
};
const reply: TMessage = {
  messageId: 'reply',
  conversationId: 'saved-chat',
  parentMessageId: prompt.messageId,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: agent.id,
  sender: agent.name,
  text: 'North led.',
};
const spec: ChatTarget = { endpoint: 'openAI', model: 'large' };
const connection = {
  baseUrl: 'https://chat.example',
  sessionKey: 'session',
  headers: () => ({ Authorization: 'Bearer token' }),
};

const started = {
  body: {
    streamId: 'saved-chat',
    conversationId: 'saved-chat',
    generationCreatedAt: 3000,
    generationProtocolVersion: 2,
    status: 'started',
  },
};

let routes: Record<string, Answer | undefined>;
let server: ReturnType<typeof serve>;
beforeEach(() => {
  routes = {
    'GET /api/config': { body: {} },
    'GET /api/convos': {
      body: {
        conversations: [{ conversationId: 'saved-chat', title: 'Regions' }],
        nextCursor: null,
      },
    },
    'GET /api/convos/saved-chat': {
      body: {
        conversationId: 'saved-chat',
        title: 'Regions',
        endpoint: 'agents',
        agent_id: agent.id,
      },
    },
    'GET /api/agents': { body: { data: [agent], has_more: false } },
    'GET /api/messages/saved-chat': { body: [prompt, reply] },
    'GET /api/agents/chat/status/saved-chat': { body: { active: false } },
    'POST /api/agents/chat/agents': started,
    'POST /api/agents/chat/openAI': started,
  };
  server = serve(routes);
});
afterEach(() => server.close());

const ready = (chat: ChatController) =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );

function send(text: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
}

/** The markup without what says nothing: the ids React numbers by position in the tree, those a new
 *  message is given, and the times, since two drawings can fall in different seconds. */
const markup = () => {
  const ids = new Map<string, string>();
  return document.body.innerHTML
    .replace(/<time [^>]*>[^<]*/g, '<time>')
    .replace(/:r[0-9a-z]+:|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
      const known = ids.get(id) ?? `id-${ids.size}`;
      ids.set(id, known);
      return known;
    });
};

const draws = async (view: (chat: ChatController) => ReactElement): Promise<string[]> => {
  const chat = createChatController();
  const drawn: string[] = [];
  render(view(chat));
  await screen.findByRole('button', { name: 'Regions' });
  drawn.push(markup());
  act(() => void chat.open('saved-chat'));
  await screen.findByText('North led.');
  await ready(chat);
  drawn.push(markup());
  send('And then?');
  await waitFor(() => expect(Stream.opened).toHaveLength(1));
  await screen.findByRole('button', { name: 'com_nav_stop_generating' });
  drawn.push(markup());
  return drawn;
};

const asked = { messageId: 'asked', parentMessageId: reply.messageId, text: 'And then?' };
const delta = (text: string) => ({
  event: 'on_message_delta',
  data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
});

/** What a host writes to get the stock panel from its parts. */
const composed = (chat: ChatController) => (
  <ChatPanelRoot {...connection} chat={chat}>
    <ChatPanelHistory />
    <ChatPanelMain>
      <ChatPanelHeader>
        <ChatPanelNew />
        <ChatPanelPicker />
      </ChatPanelHeader>
      <ChatPanelThread>
        <ChatPanelMessages />
        <ChatPanelComposer />
      </ChatPanelThread>
    </ChatPanelMain>
  </ChatPanelRoot>
);

describe('the panel', () => {
  it('draws the same from its parts', async () => {
    const stock = await draws((chat) => <ChatPanel {...connection} chat={chat} />);
    cleanup();
    expect(await draws(composed)).toEqual(stock);
  });

  it('mounts what a thread holds once when a chat opens, and keeps its rows', async () => {
    const mounted = jest.fn();
    const Probe = () => {
      useEffect(() => void mounted(), []);
      return null;
    };
    const chat = createChatController({ defaultTarget: spec });
    render(
      <ChatPanelRoot {...connection} chat={chat}>
        <ChatPanelThread>
          <Probe />
          <ChatPanelMessages />
          <ChatPanelComposer />
        </ChatPanelThread>
      </ChatPanelRoot>,
    );
    await ready(chat);
    expect(mounted).toHaveBeenCalledTimes(1);
    act(() => void chat.open('saved-chat'));
    const drawn = await screen.findByText('North led.');
    await ready(chat);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 100))));
    expect(mounted).toHaveBeenCalledTimes(2);
    expect(screen.getByText('North led.')).toBe(drawn);
  });

  it('shows a reply that ended before the panel asked what runs', async () => {
    /* An older server answers the same whether nothing ran or a reply has just ended. */
    const bodies = [[prompt]];
    routes['GET /api/messages/saved-chat'] = {
      get body() {
        return bodies.shift() ?? [prompt, reply];
      },
    };
    const chat = createChatController({ conversationId: 'saved-chat' });
    render(<ChatPanel {...connection} chat={chat} />);
    expect(await screen.findByText('North led.')).toBeInTheDocument();
  });

  it('opens a chat started in a thread that left and came back', async () => {
    const chat = createChatController({ defaultTarget: spec });
    const view = (thread: boolean) => (
      <ChatPanelRoot {...connection} chat={chat}>
        {thread && (
          <ChatPanelThread>
            <ChatPanelMessages />
            <ChatPanelComposer />
          </ChatPanelThread>
        )}
      </ChatPanelRoot>
    );
    const { rerender } = render(<StrictMode>{view(true)}</StrictMode>);
    await ready(chat);
    send('Which region led?');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () =>
      Stream.opened[0].write({
        created: true,
        message: prompt,
        turn: { responseMessageId: reply.messageId },
      }),
    );
    await waitFor(() => expect(chat.getSnapshot().conversationId).toBe('saved-chat'));
    expect(screen.queryByText('North led.')).toBeNull();
    rerender(<StrictMode>{view(false)}</StrictMode>);
    expect(chat.getSnapshot().status).toBe('loading');
    rerender(<StrictMode>{view(true)}</StrictMode>);
    await screen.findByText('North led.');
    await ready(chat);
  });

  it('does not draw its composer again for each token', async () => {
    const chat = createChatController({ conversationId: 'saved-chat' });
    const drawn = jest.fn();
    render(
      <ChatPanelRoot {...connection} chat={chat}>
        <ChatPanelThread>
          <ChatPanelMessages />
          <Profiler id="composer" onRender={drawn}>
            <ChatPanelComposer />
          </Profiler>
        </ChatPanelThread>
      </ChatPanelRoot>,
    );
    await ready(chat);
    send('And then?');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    const write = (...frames: object[]) =>
      act(async () => {
        Stream.opened[0].write(...frames);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    const turn = { responseMessageId: 'reply-2' };
    await write(
      { created: true, message: { ...prompt, ...turn, ...asked }, turn },
      {
        event: 'on_run_step',
        data: {
          id: 'step',
          runId: turn.responseMessageId,
          index: 0,
          type: 'message_creation',
          stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
          usage: null,
        },
      },
      delta('South'),
    );
    await screen.findByText(/South/);
    drawn.mockClear();
    await write(delta(' overall'));
    await screen.findByText(/overall/);
    expect(drawn).not.toHaveBeenCalled();
  });

  it.each([
    ['ChatPanelPicker', 'ChatPanelRoot', <ChatPanelPicker key="part" />],
    [
      'ChatPanelLink',
      'ChatPanelPicker',
      <ChatPanelLink key="part" label="All" onSelect={jest.fn()} />,
    ],
  ])('says where %s belongs', (part, within, element) => {
    const report = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(element)).toThrow(`\`${part}\` must be inside \`${within}\``);
    report.mockRestore();
  });
});

describe('a host', () => {
  it('keeps the picker in its own header, with choices and a row of its own', async () => {
    const chat = createChatController();
    const create = jest.fn();
    const events: ChatPanelEvent[] = [];
    render(
      <ChatPanelRoot {...connection} chat={chat} onEvent={(event) => void events.push(event)}>
        <nav aria-label="Host">
          <ChatPanelPicker options={[{ target: spec, label: 'Plain chat' }]}>
            <ChatPanelLink label="Create an agent" onSelect={create} />
          </ChatPanelPicker>
        </nav>
        <ChatPanelMain>
          <ChatPanelThread>
            <ChatPanelComposer />
          </ChatPanelThread>
        </ChatPanelMain>
      </ChatPanelRoot>,
    );
    const picker = await screen.findByTestId('chat-agent-picker');
    expect(screen.getByRole('navigation', { name: 'Host' })).toContainElement(picker);
    /* A host without `ChatPanelHistory` draws its own, and the panel reads none. */
    expect(server.calls.map(({ route }) => route)).not.toContain('GET /api/convos');
    fireEvent.click(picker);
    await screen.findByRole('menuitemradio', { name: agent.name });
    const items = screen.getByRole('menu').querySelectorAll('[role^=menuitem]');
    const rows = Array.from(items, ({ textContent }) => textContent);
    expect(rows).toEqual(['Plain chat', agent.name, 'Create an agent']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create an agent' }));
    expect(create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Plain chat' }));
    await waitFor(() => expect(picker).toHaveAccessibleName('com_ui_select_agent, Plain chat'));
    expect(events).toEqual([{ type: 'target', target: spec, reason: 'user' }]);
  });

  it('ends the history with a row of its own', async () => {
    const all = jest.fn();
    render(
      <ChatPanelRoot {...connection}>
        <ChatPanelHistory>
          <ChatPanelLink label="See all chats" onSelect={all} />
        </ChatPanelHistory>
      </ChatPanelRoot>,
    );
    await screen.findByRole('button', { name: 'Regions' });
    const rows = within(screen.getByRole('region', { name: 'com_ui_chats' })).getAllByRole(
      'button',
    );
    expect(rows.map(({ textContent }) => textContent)).toEqual(['Regions', 'See all chats']);
    fireEvent.click(rows[1]);
    expect(all).toHaveBeenCalledTimes(1);
  });

  const stopped = { ...reply, unfinished: true, error: false, finish_reason: 'cancelled' };
  const opened = async (last: TMessage) => {
    routes['GET /api/messages/saved-chat'] = { body: [prompt, last] };
    const chat = createChatController({ defaultTarget: spec });
    render(
      <ChatPanelRoot {...connection} chat={chat}>
        <ChatPanelMain>
          <ChatPanelThread>
            <ChatPanelMessages />
          </ChatPanelThread>
        </ChatPanelMain>
      </ChatPanelRoot>,
    );
    await ready(chat);
    act(() => void chat.open('saved-chat'));
    await screen.findByText(prompt.text);
  };

  it.each([
    ['no parts', { text: '', content: [] }],
    ['plain text', { text: '', content: undefined }],
  ] satisfies [string, Partial<TMessage>][])(
    'keeps the row of a reply stopped before its first word, saved with %s',
    async (_label, body) => {
      await opened({ ...stopped, ...body });
      expect(await screen.findByText('com_ui_stopped')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_regenerate' })).toBeInTheDocument();
    },
  );

  it('shows the unfinished notice on a blank reply that nobody is known to have stopped', async () => {
    await opened({ ...stopped, text: '', content: [], finish_reason: undefined });
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('com_ui_response_incomplete');
  });

  it.each([
    ['text', { content: undefined }],
    ['parts', { text: '', content: [{ type: ContentTypes.TEXT, text: 'North led.' }] }],
  ] satisfies [string, Partial<TMessage>][])(
    'ends a reply of %s that the reader stopped with what was written',
    async (_label, body) => {
      await opened({ ...stopped, ...body });
      expect(await screen.findByText('North led.')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      cleanup();
      await opened({ ...stopped, ...body, finish_reason: undefined });
      expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_response_incomplete');
    },
  );
});
