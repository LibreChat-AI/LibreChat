/**
 * @jest-environment jsdom
 */
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { Answer } from '../../../__fixtures__/server';
import type { ChatController } from '../controller';
import type { ChatTarget } from '../target';
import { ChatPanelComposer } from '../../panel/Composer';
import { ChatPanelMessages } from '../../panel/Messages';
import { ChatPanelLanding } from '../../panel/Landing';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanelThread } from '../../panel/Thread';
import { createChatController } from '../controller';
import { serve } from '../../../__fixtures__/server';
import { ChatPanelRoot } from '../../panel/Root';

const none = '00000000-0000-0000-0000-000000000000';
const plain: ChatTarget = { endpoint: 'openAI', model: 'gpt-5' };
const spec: ChatTarget = { ...plain, spec: 'analyst' };
const saved: TMessage[] = [
  {
    messageId: 'q1',
    conversationId: 'saved',
    parentMessageId: none,
    isCreatedByUser: true,
    text: 'First',
  },
  {
    messageId: 'a1',
    conversationId: 'saved',
    parentMessageId: 'q1',
    isCreatedByUser: false,
    text: 'One',
    endpoint: 'openAI',
    model: 'gpt-5',
  },
];
const started = (id: string): Answer => ({
  body: {
    streamId: id,
    conversationId: id,
    generationCreatedAt: 3000,
    generationProtocolVersion: 2,
    status: 'started',
  },
});

let routes: Record<string, Answer | undefined>;
let server: ReturnType<typeof serve>;
beforeEach(() => {
  routes = {
    'GET /api/config': {
      body: {
        modelSpecs: {
          list: [
            {
              name: 'analyst',
              label: 'Analyst',
              preset: { endpoint: 'openAI', model: 'gpt-5', max_tokens: 900 },
            },
          ],
        },
      },
    },
    'GET /api/convos': { body: { conversations: [], nextCursor: null } },
    'GET /api/convos/saved': { body: { conversationId: 'saved', title: 'Saved', ...plain } },
    'GET /api/agents': { body: { data: [] } },
    'GET /api/messages/saved': { body: saved },
    'GET /api/messages/fresh': { body: [] },
    'GET /api/agents/chat/status/saved': { body: { active: false } },
    'GET /api/agents/chat/status/fresh': { body: { active: false } },
    'POST /api/agents/chat/openAI': started('fresh'),
    'POST /api/agents/chat/abort': { body: { success: true } },
  };
  server = serve(routes);
});
afterEach(() => server.close());

function gate() {
  let open: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open };
}
const field = () => screen.getByRole('textbox');
const landing = () => screen.queryByRole('button', { name: 'Regions' });
const texts = () => screen.queryAllByTestId('message-body').map((body) => body.textContent ?? '');
const posts = () => server.calls.filter(({ route }) => route === 'POST /api/agents/chat/openAI');
const send = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
};
/** Lets what the click started run, without anything the server is asked for. */
const settle = () => act(async () => undefined);
const write = (...frames: object[]) =>
  act(async () => Stream.opened[Stream.opened.length - 1].write(...frames));

async function open(id: string | null = null, target = plain): Promise<ChatController> {
  const chat = createChatController({ defaultTarget: target });
  render(
    <StrictMode>
      <ChatPanelRoot
        baseUrl="https://chat.example"
        headers={() => ({})}
        sessionKey="reader"
        chat={chat}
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
    </StrictMode>,
  );
  if (id) act(() => void chat.open(id));
  await ready(chat);
  return chat;
}
const ready = (chat: ChatController) =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );

describe('a sent message, before the server answers', () => {
  it.each<[string, string | null, string[]]>([
    ['a new chat', null, []],
    ['a saved chat', 'saved', ['First', 'One']],
  ])('is on the page with an empty reply in %s', async (_name, id, above) => {
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started(id ?? 'fresh'), held: answer.held };
    await open(id);
    send('Hello');
    await settle();

    expect(texts()).toEqual([...above, 'Hello', '']);
    expect(landing()).toBeNull();
    expect(field()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'com_nav_stop_generating' })).toBeVisible();
    await act(async () => answer.open());
  });

  it('is there for a suggestion, and in a second new chat', async () => {
    const chat = await open('saved');
    act(() => void chat.open(null));
    await ready(chat);
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    fireEvent.click(await screen.findByRole('button', { name: 'Regions' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await settle();

    expect(texts()).toEqual(['Which region led?', '']);
    expect(landing()).toBeNull();
    await act(async () => answer.open());
  });

  it('waits for no preset of its model spec, which the request still carries', async () => {
    const config = gate();
    routes['GET /api/config'] = { ...routes['GET /api/config'], held: config.held };
    await open(null, spec);
    send('Hello');
    await settle();

    expect(texts()).toEqual(['Hello', '']);
    expect(posts()).toHaveLength(0);
    await act(async () => config.open());
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toMatchObject({ text: 'Hello', spec: 'analyst', max_tokens: 900 });
  });

  it('is not sent when the reader stops it while that preset loads', async () => {
    const config = gate();
    routes['GET /api/config'] = { ...routes['GET /api/config'], held: config.held };
    await open(null, spec);
    send('Hello');
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    await waitFor(() => expect(texts()).toEqual([]));
    await act(async () => config.open());
    expect(landing()).toBeVisible();
    expect(field()).toHaveValue('Hello');
    expect(screen.queryAllByRole('alert')).toEqual([]);
    expect(posts()).toHaveLength(0);
  });

  it('stays one row from the click to the saved reply', async () => {
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('saved'), held: answer.held };
    await open('saved');
    send('Hello');
    await settle();
    const row = screen.getByText('Hello').closest('.message-render');
    const body = posts()[0].body as Partial<TMessage>;
    expect(body).toMatchObject({
      parentMessageId: 'a1',
      overrideUserMessageId: `${body.messageId}__0`,
    });

    await act(async () => answer.open());
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    const prompt = {
      ...saved[0],
      messageId: String(body.messageId),
      parentMessageId: 'a1',
      text: 'Hello',
    };
    const reply = { ...saved[1], messageId: 'a2', parentMessageId: prompt.messageId, text: 'Two' };
    await write({ created: true, message: prompt, turn: { responseMessageId: 'a2' } });
    expect(texts()).toEqual(['First', 'One', 'Hello', '']);
    routes['GET /api/messages/saved'] = { body: [...saved, prompt, reply] };
    await write({
      final: true,
      terminalStatus: 'complete',
      conversation: { conversationId: 'saved' },
      requestMessage: prompt,
      responseMessage: reply,
    });
    await waitFor(() => expect(texts()).toEqual(['First', 'One', 'Hello', 'Two']));
    expect(screen.getByText('Hello').closest('.message-render')).toBe(row);
  });

  it('keeps one row when the server stores it under an id of its own', async () => {
    await open();
    send('Hello');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    const prompt = { ...saved[0], messageId: 'stored', conversationId: 'fresh', text: 'Hello' };
    await write({ created: true, message: prompt, turn: { responseMessageId: 'a2' } });
    expect(texts()).toEqual(['Hello', '']);
  });
});

describe('a message the server does not run', () => {
  it.each<[string, Answer]>([
    ['the server refuses it', { status: 400 }],
    ['the connection fails', { status: 502 }],
  ])('goes back to the box, and the chat as it was, when %s', async (_name, failure) => {
    for (const [id, above] of [
      [null, []],
      ['saved', ['First', 'One']],
    ] as const) {
      const answer = gate();
      routes['POST /api/agents/chat/openAI'] = { ...failure, held: answer.held };
      const chat = await open(id);
      send('Hello');
      await settle();
      expect(texts()).toEqual([...above, 'Hello', '']);
      await act(async () => answer.open());
      await waitFor(() => expect(field()).toHaveValue('Hello'));
      expect(texts()).toEqual(above);
      expect(landing() != null).toBe(id == null);
      expect(chat.getSnapshot().conversationId).toBe(id);
      document.body.innerHTML = '';
    }
  });

  it.each<[string, string | null, string[]]>([
    ['a new chat', null, []],
    ['a saved chat', 'saved', ['First', 'One']],
  ])('goes back to the box when the reader stops it first in %s', async (_name, id, above) => {
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started(id ?? 'fresh'), held: answer.held };
    await open(id);
    send('Hello');
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    await waitFor(() => expect(field()).toHaveValue('Hello'));
    await waitFor(() => expect(texts()).toEqual(above));
    expect(landing() != null).toBe(id == null);
    expect(screen.queryAllByRole('alert')).toEqual([]);
    await act(async () => answer.open());
    await settle();
    expect(screen.queryAllByRole('alert')).toEqual([]);
    expect(field()).toHaveValue('Hello');
  });

  it('cancels a new chat on the server by request id when stopped before the answer, and lets the reader send again', async () => {
    const answer = gate();
    const cancel = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    routes['POST /api/agents/chat/abort'] = {
      body: { success: true, fenced: true, generationProtocolVersion: 2 },
      held: cancel.held,
    };
    await open();
    send('Hello');
    await waitFor(() => expect(posts()).toHaveLength(1));
    const firstRequestId = (posts()[0].body as { clientRequestId?: string }).clientRequestId;
    expect(typeof firstRequestId).toBe('string');

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    const aborts = () =>
      server.calls.filter(({ route }) => route === 'POST /api/agents/chat/abort');
    await waitFor(() => expect(aborts()).toHaveLength(1));
    expect(aborts()[0].body).toEqual({ clientRequestId: firstRequestId });

    await act(async () => cancel.open());
    await waitFor(() => expect(field()).toHaveValue('Hello'));
    await waitFor(() => expect(texts()).toEqual([]));
    expect(landing()).toBeVisible();
    expect(screen.queryAllByRole('alert')).toEqual([]);

    await act(async () => answer.open());
    await settle();
    expect(aborts()).toHaveLength(1);
    expect(screen.queryAllByRole('alert')).toEqual([]);

    const second = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('second-chat'), held: second.held };
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toMatchObject({ text: 'Hello' });
    expect((posts()[1].body as { conversationId?: string }).conversationId).toBeUndefined();
    expect((posts()[1].body as { clientRequestId?: string }).clientRequestId).not.toBe(
      firstRequestId,
    );
    await act(async () => second.open());
  });

  it('keeps the new chat when stopping before the answer catches a reply already saved on the server', async () => {
    const answer = gate();
    const partialPrompt: TMessage = {
      messageId: 'q-fresh',
      conversationId: 'fresh',
      parentMessageId: none,
      isCreatedByUser: true,
      text: 'Hello',
    };
    const partialReply: TMessage = {
      messageId: 'a-fresh',
      conversationId: 'fresh',
      parentMessageId: 'q-fresh',
      isCreatedByUser: false,
      text: 'Partial answer',
      unfinished: true,
      finish_reason: 'cancelled',
      endpoint: 'openAI',
      model: 'gpt-5',
    };
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    routes['POST /api/agents/chat/abort'] = {
      body: { success: true, aborted: 'fresh', generationProtocolVersion: 2 },
    };
    routes['GET /api/messages/fresh'] = { body: [partialPrompt, partialReply] };
    routes['GET /api/convos/fresh'] = {
      body: { conversationId: 'fresh', title: 'Fresh', ...plain },
    };

    const chat = await open();
    send('Hello');
    await waitFor(() => expect(posts()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));

    await waitFor(() => expect(texts()).toEqual(['Hello', 'Partial answer']));
    expect(field()).toHaveValue('');
    expect(landing()).toBeNull();
    expect(screen.queryAllByRole('alert')).toEqual([]);
    expect(chat.getSnapshot().conversationId).toBe('fresh');
    await act(async () => answer.open());
  });

  it('keeps the draft out of the box with one notice when new-chat Stop fails with 500, and lets Stop succeed on retry', async () => {
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    routes['POST /api/agents/chat/abort'] = { status: 500 };

    const chat = await open();
    send('Hello');
    await waitFor(() => expect(posts()).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_stop_failed');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(field()).toHaveValue('');
    expect(landing()).toBeNull();
    expect(chat.getSnapshot().conversationId).toBeNull();

    routes['POST /api/agents/chat/abort'] = {
      body: { success: true, fenced: true, generationProtocolVersion: 2 },
    };
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    await waitFor(() => expect(field()).toHaveValue('Hello'));
    await waitFor(() => expect(texts()).toEqual([]));
    expect(landing()).toBeVisible();
    expect(screen.queryAllByRole('alert')).toEqual([]);
    const aborts = server.calls.filter(({ route }) => route === 'POST /api/agents/chat/abort');
    expect(aborts).toHaveLength(2);
    await act(async () => answer.open());
  });

  it('treats 404 on clientRequestId from an older server as unconfirmed and cancels once the start answers', async () => {
    const answer = gate();
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    routes['POST /api/agents/chat/abort'] = { status: 404 };
    routes['GET /api/messages/fresh'] = { status: 404 };

    await open();
    send('Hello');
    await waitFor(() => expect(posts()).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_stop_failed');
    expect(field()).toHaveValue('');
    expect(landing()).toBeNull();

    routes['POST /api/agents/chat/abort'] = {
      body: { success: true, aborted: 'fresh' },
    };
    await act(async () => answer.open());
    await waitFor(() => expect(field()).toHaveValue('Hello'));
    await waitFor(() => expect(texts()).toEqual([]));
    expect(landing()).toBeVisible();
    expect(screen.queryAllByRole('alert')).toEqual([]);
    const aborts = server.calls.filter(({ route }) => route === 'POST /api/agents/chat/abort');
    expect(aborts).toHaveLength(2);
    expect(aborts[1].body).toEqual(
      expect.objectContaining({
        streamId: 'fresh',
        generationCreatedAt: 3000,
      }),
    );
  });

  it('keeps the stopped chat id and lets Retry load messages when reading the stopped chat fails', async () => {
    const answer = gate();
    const partialPrompt: TMessage = {
      messageId: 'q-fresh',
      conversationId: 'fresh',
      parentMessageId: none,
      isCreatedByUser: true,
      text: 'Hello',
    };
    const partialReply: TMessage = {
      messageId: 'a-fresh',
      conversationId: 'fresh',
      parentMessageId: 'q-fresh',
      isCreatedByUser: false,
      text: 'Partial answer',
      unfinished: true,
      finish_reason: 'cancelled',
      endpoint: 'openAI',
      model: 'gpt-5',
    };
    routes['POST /api/agents/chat/openAI'] = { ...started('fresh'), held: answer.held };
    routes['POST /api/agents/chat/abort'] = {
      body: { success: true, aborted: 'fresh', generationProtocolVersion: 2 },
    };
    routes['GET /api/messages/fresh'] = { status: 500 };
    routes['GET /api/convos/fresh'] = {
      body: { conversationId: 'fresh', title: 'Fresh', ...plain },
    };

    const chat = await open();
    send('Hello');
    await waitFor(() => expect(posts()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_conversation_load_error');
    expect(field()).toHaveValue('');
    expect(chat.getSnapshot().conversationId).toBe('fresh');

    routes['GET /api/messages/fresh'] = { body: [partialPrompt, partialReply] };
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    await waitFor(() => expect(texts()).toEqual(['Hello', 'Partial answer']));
    expect(field()).toHaveValue('');
    expect(screen.queryAllByRole('alert')).toEqual([]);
    await act(async () => answer.open());
  });
});
