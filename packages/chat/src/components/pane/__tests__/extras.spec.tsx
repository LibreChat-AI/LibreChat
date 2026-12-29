/**
 * @jest-environment jsdom
 */
import { StrictMode } from 'react';
import { getSpeechText } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatPanelMessagesProps } from '../../panel/Messages';
import type { ChatPanelPickerProps } from '../../panel/Picker';
import type { ChatPanelRootProps } from '../../panel/Root';
import type { Answer } from '../../../__fixtures__/server';
import type { ChatPanelEvent } from '../events';
import { ChatPanelMessages } from '../../panel/Messages';
import { ChatPanelComposer } from '../../panel/Composer';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanelAction } from '../../panel/Action';
import { ChatPanelPicker } from '../../panel/Picker';
import { ChatPanelThread } from '../../panel/Thread';
import { serve } from '../../../__fixtures__/server';
import { createChatController } from '../controller';
import { ChatPanelFork } from '../../panel/Fork';
import { ChatPanelRoot } from '../../panel/Root';

jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn(() => true) }));
/** Every toolbar reads its message's speech text once for each time it renders. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, getSpeechText: jest.fn(actual.getSpeechText) };
});

const id = 'saved-chat';
const SECRET = 'nobody else may read this';
const prompt: TMessage = {
  messageId: 'prompt',
  conversationId: id,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Which region led?',
};
const reply: TMessage = {
  ...prompt,
  messageId: 'reply',
  parentMessageId: prompt.messageId,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: 'agent_analyst',
  text: 'North led.',
};
const other: TMessage = { ...reply, messageId: 'other', text: 'West led.' };
const failed: TMessage = { ...reply, messageId: 'failed', text: 'It broke.', error: true };
const ran = (tool: string, call: string, output = SECRET) => ({
  type: 'tool_call',
  tool_call: { id: call, name: tool, args: SECRET, output, progress: 1, type: 'tool_call' },
});

let routes: Record<string, Answer | undefined>;
let server: ReturnType<typeof serve>;
let events: ChatPanelEvent[];
beforeEach(() => {
  events = [];
  routes = {
    'GET /api/config': { body: {} },
    [`GET /api/convos/${id}`]: {
      body: { conversationId: id, title: 'Regions', endpoint: 'agents', agent_id: 'agent_analyst' },
    },
    'GET /api/convos/forked-chat': {
      body: { conversationId: 'forked-chat', endpoint: 'agents', agent_id: 'agent_analyst' },
    },
    'GET /api/agents': {
      body: {
        data: [
          { id: 'agent_analyst', name: 'Analyst', description: 'Knows the numbers' },
          { id: 'agent_plain', name: 'Plain' },
        ],
      },
    },
    [`GET /api/messages/${id}`]: { body: [prompt, reply] },
    'GET /api/messages/forked-chat': {
      body: [prompt, { ...reply, text: 'A copy.' }].map((message) => ({
        ...message,
        messageId: `${message.messageId}-copy`,
        conversationId: 'forked-chat',
      })),
    },
    [`GET /api/agents/chat/status/${id}`]: { body: { active: false } },
    'GET /api/agents/chat/status/forked-chat': { body: { active: false } },
    'POST /api/convos/fork': { body: { conversation: { conversationId: 'forked-chat' } } },
  };
  server = serve(routes);
});
afterEach(() => server.close());

type Parts = {
  extra?: ReactNode;
  actions?: ChatPanelMessagesProps['actions'];
  picker?: ChatPanelPickerProps;
  root?: Partial<ChatPanelRootProps>;
};

/** A host's panel on the saved chat. `paint` renders the host again. */
async function mount(parts: Parts = {}, text = 'North led.') {
  const chat = createChatController({ conversationId: id });
  const view = ({ extra, actions, picker, root }: Parts): ReactElement => (
    <StrictMode>
      <ChatPanelRoot
        baseUrl="https://chat.example"
        headers={() => ({})}
        sessionKey="reader"
        chat={chat}
        onEvent={(event) => void events.push(event)}
        {...root}
      >
        <ChatPanelPicker {...picker} />
        <ChatPanelThread>
          <ChatPanelMessages actions={actions}>{extra}</ChatPanelMessages>
          <ChatPanelComposer />
        </ChatPanelThread>
      </ChatPanelRoot>
    </StrictMode>
  );
  const { rerender } = render(view(parts));
  await screen.findByText(text);
  await waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );
  await waitFor(() => expect(events).toHaveLength(1));
  events.length = 0;
  return { chat, paint: (next: Parts) => rerender(view(next)) };
}

const rowOf = (text: string) => {
  const row = screen.getByText(text).closest<HTMLElement>('.message-render');
  if (!row) throw new Error(`No row holds "${text}"`);
  return within(row);
};
const told = (type: ChatPanelEvent['type']) => events.filter((event) => event.type === type);

describe("a host's own action", () => {
  const open = (props: Partial<Parameters<typeof ChatPanelAction>[0]> = {}) => (
    <ChatPanelAction label="Open in app" icon={<svg />} onSelect={jest.fn()} {...props} />
  );

  it('is a button of each reply, and hands over its message and chat', async () => {
    const onSelect = jest.fn();
    await mount({ extra: open({ onSelect }) });
    expect(screen.getAllByRole('button', { name: 'Open in app' })).toHaveLength(1);
    fireEvent.click(rowOf('North led.').getByRole('button', { name: 'Open in app' }));
    expect(onSelect).toHaveBeenCalledWith({
      message: expect.objectContaining({ messageId: 'reply', text: 'North led.' }),
      conversationId: id,
    });
  });

  it('is left out of a failed reply, and `when` decides otherwise', async () => {
    routes[`GET /api/messages/${id}`] = { body: [prompt, failed] };
    const { paint } = await mount({ extra: open() }, 'Which region led?');
    expect(screen.queryByRole('button', { name: 'Open in app' })).toBeNull();
    paint({ extra: open({ when: ({ isCreatedByUser }) => isCreatedByUser }) });
    expect(rowOf('Which region led?').getByRole('button', { name: 'Open in app' })).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Open in app' })).toHaveLength(1);
  });

  it('stays in rows that offer none of LibreChat’s actions', async () => {
    await mount({ extra: open(), actions: false });
    expect(rowOf('North led.').getAllByRole('button')).toEqual([
      screen.getByRole('button', { name: 'Open in app' }),
    ]);
  });

  it('waits for a reply to end', async () => {
    const asked = { ...prompt, messageId: 'asked', parentMessageId: 'reply', text: 'And then?' };
    const answer = { ...reply, messageId: 'answer', parentMessageId: 'asked', text: 'South.' };
    routes['POST /api/agents/chat/agents'] = {
      body: {
        streamId: id,
        conversationId: id,
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
        status: 'started',
      },
    };
    await mount({ extra: open({ when: () => true }) });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'And then?' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    const write = (frame: object) => act(async () => Stream.opened[0].write(frame));
    await write({ created: true, message: asked, turn: { responseMessageId: 'answer' } });
    const offered = () => screen.getAllByRole('button', { name: 'Open in app' });
    await waitFor(() => expect(offered()).toHaveLength(3));
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply, asked, answer] };
    await write({
      final: true,
      conversation: { conversationId: id },
      requestMessage: asked,
      responseMessage: answer,
    });
    await waitFor(() => expect(offered()).toHaveLength(4));
  });

  it('draws no toolbar again when the host renders again', async () => {
    const { paint } = await mount({ extra: open() });
    const read = jest.mocked(getSpeechText);
    read.mockClear();
    paint({ extra: open({ label: 'Open there' }) });
    expect(rowOf('North led.').getByRole('button', { name: 'Open there' })).toBeVisible();
    expect(read).not.toHaveBeenCalled();
  });

  it('is offered in a new chat, like a fork, once the server has it', async () => {
    routes['POST /api/agents/chat/agents'] = {
      body: {
        streamId: 'new-chat',
        conversationId: 'new-chat',
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
        status: 'started',
      },
    };
    const extra = (
      <>
        <ChatPanelFork />
        {open({ when: () => true })}
      </>
    );
    const { chat } = await mount({ extra });
    act(() => void chat.open(null));
    act(() => chat.select({ endpoint: 'agents', agentId: 'agent_analyst' }));
    await waitFor(() => expect(chat.getSnapshot().targetStatus).toBe('ready'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'Open in app' })).toBeNull();
    const asked = { ...prompt, messageId: 'asked', conversationId: 'new-chat', text: 'Hello' };
    await act(async () =>
      Stream.opened[0].write({
        created: true,
        message: asked,
        turn: { responseMessageId: 'answer' },
      }),
    );
    await screen.findByText('Hello');
    expect(rowOf('Hello').getByRole('button', { name: 'Open in app' })).toBeVisible();
    expect(rowOf('Hello').getByRole('button', { name: 'com_ui_more_options' })).toBeVisible();
  });

  it('says where it belongs when it is put somewhere else', () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(open())).toThrow('`ChatPanelAction` must be inside `ChatPanelMessages`');
    expect(() => render(<ChatPanelFork />)).toThrow(
      '`ChatPanelFork` must be inside `ChatPanelMessages`',
    );
    quiet.mockRestore();
  });
});

describe('the toolbar of a message above the newest', () => {
  it('is drawn again once when a turn is over, though the saved messages are read again', async () => {
    const asked = { ...prompt, messageId: 'asked', parentMessageId: 'reply', text: 'And then?' };
    const answer = { ...reply, messageId: 'answer', parentMessageId: 'asked', text: 'South.' };
    routes['POST /api/agents/chat/agents'] = {
      body: {
        streamId: id,
        conversationId: id,
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
        status: 'started',
      },
    };
    await mount();
    const read = jest.mocked(getSpeechText);
    /** Strict mode draws everything twice. */
    const drawn = () => {
      const count = read.mock.calls.filter(([{ text }]) => text === prompt.text).length / 2;
      read.mockClear();
      return count;
    };
    /** Outside `act`, which would draw together what a browser draws one after the other. */
    const write = async (frame: object) => {
      Stream.opened[0].write(frame);
    };
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'And then?' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await write({ created: true, message: asked, turn: { responseMessageId: 'answer' } });
    await screen.findByText('And then?');
    drawn();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply, asked, answer], held };
    await write({
      final: true,
      conversation: { conversationId: id },
      requestMessage: asked,
      responseMessage: answer,
    });
    await screen.findByText('South.');
    expect(drawn()).toBe(0);
    release();
    await screen.findByRole('button', { name: 'com_nav_send_message' });
    expect(drawn()).toBe(1);
  });
});

describe('forking', () => {
  const start = async () => {
    fireEvent.click(rowOf('North led.').getByRole('button', { name: 'com_ui_more_options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_fork' }));
    const form = await screen.findByRole('menu', { name: 'com_ui_fork' });
    fireEvent.click(within(form).getByRole('button', { name: 'com_ui_fork' }));
  };
  const asked = () => server.calls.filter(({ route }) => route === 'POST /api/convos/fork');

  it('is offered only where the host asks for it', async () => {
    const { paint } = await mount({ actions: { feedback: false } });
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
    paint({ actions: { feedback: false }, extra: <ChatPanelFork /> });
    expect(screen.getAllByRole('button', { name: 'com_ui_more_options' })).toHaveLength(2);
    paint({ actions: { feedback: false } });
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
  });

  it('is left out where the backend cannot', async () => {
    await mount({
      actions: { feedback: false },
      extra: <ChatPanelFork />,
      root: { extendBackend: () => ({ forkConversation: undefined }) },
    });
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
  });

  it('copies the chat and opens the copy', async () => {
    const { chat } = await mount({ extra: <ChatPanelFork /> });
    await start();
    await waitFor(() => expect(screen.getByText('A copy.')).toBeVisible());
    expect(asked()).toEqual([
      expect.objectContaining({
        body: {
          messageId: 'reply',
          conversationId: id,
          option: 'targetLevel',
          splitAtTarget: false,
          latestMessageId: 'reply',
        },
      }),
    ]);
    expect(chat.getSnapshot().conversationId).toBe('forked-chat');
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
    expect(screen.getByText('com_ui_fork_success').closest('[role="status"]')).toBeVisible();
    expect(told('conversation')).toEqual([
      {
        type: 'conversation',
        reason: 'forked',
        conversationId: 'forked-chat',
        previousId: id,
        origin: 'user',
      },
    ]);
  });

  it.each([
    ['com_ui_fork_error', 500],
    ['com_ui_fork_error_rate_limit', 429],
  ])('says %s when the server answers %d, and stays', async (message, status) => {
    routes['POST /api/convos/fork'] = { status };
    const { chat } = await mount({ extra: <ChatPanelFork /> });
    await start();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(chat.getSnapshot().conversationId).toBe(id);
    expect(events).toEqual([]);
  });

  it('leaves a reader who has moved on where they are', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    routes['POST /api/convos/fork'] = {
      held,
      body: { conversation: { conversationId: 'forked-chat' } },
    };
    const { chat } = await mount({ extra: <ChatPanelFork /> });
    await start();
    await waitFor(() => expect(asked()).toHaveLength(1));
    act(() => void chat.open(null));
    await act(async () => answer());
    expect(await screen.findByText('com_ui_fork_success')).toBeVisible();
    expect(chat.getSnapshot().conversationId).toBeNull();
    expect(told('conversation')).toEqual([expect.objectContaining({ reason: 'cleared' })]);
  });
});

describe('what the host is told', () => {
  it('names the message of a copy, an edit, a rating and a step between branches', async () => {
    routes[`GET /api/messages/${id}`] = { body: [prompt, reply, other] };
    routes[`PUT /api/messages/${id}/prompt`] = { body: {} };
    routes[`PUT /api/messages/${id}/other/feedback`] = {
      body: {
        messageId: 'other',
        conversationId: id,
        feedback: { rating: 'thumbsDown', text: SECRET },
      },
    };
    await mount({}, 'West led.');
    fireEvent.click(rowOf('West led.').getByRole('button', { name: 'com_ui_copy_to_clipboard' }));
    fireEvent.click(rowOf('Which region led?').getByRole('button', { name: 'com_ui_edit' }));
    const editor = within(screen.getByRole('region', { name: 'com_ui_edit_message' }));
    fireEvent.change(editor.getByRole('textbox'), { target: { value: SECRET } });
    fireEvent.click(editor.getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(told('action')).toHaveLength(2));

    fireEvent.click(rowOf('West led.').getByRole('button', { name: 'com_ui_more_options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_feedback_negative' }));
    const reasons = await screen.findByRole('menu', { name: 'com_ui_feedback_negative' });
    fireEvent.click(within(reasons).getAllByRole('menuitem')[0]);
    await waitFor(() => expect(told('action')).toHaveLength(3));

    fireEvent.click(rowOf('West led.').getByRole('button', { name: 'com_ui_previous_sibling' }));
    const at = { type: 'action', conversationId: id };
    await waitFor(() => expect(told('action')).toHaveLength(4));
    expect(told('action')).toEqual([
      { ...at, action: 'copy', messageId: 'other' },
      { ...at, action: 'edit', messageId: 'prompt' },
      { ...at, action: 'feedback', messageId: 'other', rating: 'thumbsDown', hasText: true },
      { ...at, action: 'siblings', messageId: 'other' },
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('says nothing of an edit or a rating the server refused', async () => {
    routes[`PUT /api/messages/${id}/prompt`] = { status: 500 };
    await mount();
    fireEvent.click(rowOf('Which region led?').getByRole('button', { name: 'com_ui_edit' }));
    const editor = within(screen.getByRole('region', { name: 'com_ui_edit_message' }));
    fireEvent.change(editor.getByRole('textbox'), { target: { value: 'Which one?' } });
    fireEvent.click(editor.getByRole('button', { name: 'com_ui_save' }));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(events).toEqual([]);
  });

  it('tells reasoning, one tool and a group of them apart', async () => {
    routes[`GET /api/messages/${id}`] = {
      body: [
        prompt,
        {
          ...reply,
          content: [
            { type: 'think', think: SECRET },
            { type: 'text', text: 'First.' },
            ran('search', 'one'),
            { type: 'text', text: 'Then.' },
            { type: 'think', think: SECRET },
            ran('lookup', 'two'),
            { type: 'text', text: 'And then.' },
            ran('search', 'three'),
            /* A provider can give two calls of one reply the same id. */
            ran('fetch', 'one'),
            { type: 'text', text: 'North led.' },
          ],
        },
      ],
    };
    await mount();
    const row = rowOf('North led.');
    const closed = () => row.getAllByRole('button', { expanded: false });
    const at = { type: 'disclosure', messageId: 'reply', conversationId: id };
    closed().forEach((toggle) => fireEvent.click(toggle));
    await waitFor(() => expect(events).toHaveLength(4));
    expect(events).toEqual([
      { ...at, kind: 'reasoning', open: true },
      { ...at, kind: 'tool', open: true, tool: 'search' },
      { ...at, kind: 'group', open: true, tool: 'lookup' },
      { ...at, kind: 'group', open: true },
    ]);
    events.length = 0;
    const [card] = closed().slice(-1);
    fireEvent.click(card);
    fireEvent.click(card);
    await waitFor(() => expect(events).toHaveLength(2));
    expect(events).toEqual([
      { ...at, kind: 'tool', open: true, tool: 'fetch' },
      { ...at, kind: 'tool', open: false, tool: 'fetch' },
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('tells a group that its failures open, once', async () => {
    const failure = 'Error processing tool: unavailable';
    routes[`GET /api/messages/${id}`] = {
      body: [
        prompt,
        {
          ...reply,
          content: [
            ran('search', 'one'),
            ran('fetch', 'two', failure),
            { type: 'text', text: 'North led.' },
          ],
        },
      ],
    };
    await mount();
    const pill = rowOf('North led.').getByTestId('failed-reveal-pill');
    const group = { type: 'disclosure', kind: 'group', messageId: 'reply', conversationId: id };
    const groups = () =>
      events.filter((event) => event.type === 'disclosure' && event.kind === 'group');
    fireEvent.click(pill);
    await waitFor(() => expect(groups()).toEqual([{ ...group, open: true }]));
    fireEvent.click(rowOf('North led.').getAllByRole('button', { expanded: true })[0]);
    await waitFor(() =>
      expect(groups()).toEqual([
        { ...group, open: true },
        { ...group, open: false },
      ]),
    );
  });
});

describe('the picker', () => {
  it("shows an agent's own picture where the host names no icon", async () => {
    const pictured = {
      id: 'agent_analyst',
      name: 'Analyst',
      avatar: { filepath: 'https://chat.example/images/analyst.png', source: 'local' },
    };
    routes['GET /api/agents'] = {
      body: { data: [pictured, { ...pictured, id: 'agent_own', name: 'Own' }] },
    };
    await mount({
      picker: {
        describe: ({ id }) =>
          id === 'agent_own'
            ? { icon: <svg data-testid="mark" /> }
            : { description: 'Knows the numbers' },
      },
    });
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    const row = await screen.findByRole('menuitemradio', { name: 'Analyst' });
    const picture = row.querySelector('img');
    expect(picture).toHaveAttribute('src', pictured.avatar.filepath);
    if (picture) fireEvent.error(picture);
    expect(row.querySelector('img')).toBeNull();
    expect(row.querySelector('svg')).not.toBeNull();
    const own = screen.getByRole('menuitemradio', { name: 'Own' });
    expect(within(own).getByTestId('mark')).toBeInTheDocument();
    expect(own.querySelector('img')).toBeNull();
  });

  it("puts a line and an icon of the host's beside an agent, and beside a choice of its own", async () => {
    await mount({
      picker: {
        options: [
          {
            target: { endpoint: 'openAI', model: 'large' },
            label: 'General help',
            description: 'For anything',
          },
        ],
        describe: ({ description }) =>
          description ? { description, icon: <svg data-testid="mark" /> } : undefined,
      },
    });
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    const row = await screen.findByRole('menuitemradio', { name: 'Analyst' });
    expect(row).toHaveAttribute('aria-description', 'Knows the numbers');
    expect(row).toHaveTextContent('AnalystKnows the numbers');
    expect(within(row).getByTestId('mark')).toBeInTheDocument();
    expect(row).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitemradio', { name: 'General help' })).toHaveTextContent(
      'For anything',
    );
    const plain = screen.getByRole('menuitemradio', { name: 'Plain' });
    expect(plain).toHaveTextContent(/^Plain$/);
    fireEvent.click(plain);
    await waitFor(() =>
      expect(told('target')).toEqual([
        { type: 'target', target: { endpoint: 'agents', agentId: 'agent_plain' }, reason: 'user' },
      ]),
    );
  });
});
