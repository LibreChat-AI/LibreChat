/**
 * @jest-environment jsdom
 */
import copy from 'copy-to-clipboard';
import { ContentTypes, Tools } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TAttachment, TMessage } from 'librechat-data-provider';
import type { ContentPartsSlots } from '../contentTypes';
import { Stream } from '../../__fixtures__/stream';
import { ChatPanel } from '../pane/Panel';

jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn(() => true) }));

const id = 'sales-chat';
const returned = (messageId: string, ...ids: string[]): TAttachment => ({
  type: Tools.ui_resources,
  toolCallId: 'call',
  messageId,
  conversationId: id,
  [Tools.ui_resources]: ids.map((resourceId) => ({
    resourceId,
    uri: `ui://${resourceId}`,
    mimeType: 'application/json',
    text: '{}',
  })),
});
const ask = (turn: number, text: string): TMessage => ({
  messageId: `prompt-${turn}`,
  conversationId: id,
  parentMessageId: turn === 0 ? '00000000-0000-0000-0000-000000000000' : `reply-${turn - 1}`,
  isCreatedByUser: true,
  text,
});
const answer = (turn: number, text: string, attachments?: TAttachment[]): TMessage => ({
  messageId: `reply-${turn}`,
  conversationId: id,
  parentMessageId: `prompt-${turn}`,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: 'agent_analyst',
  text: '',
  content: [{ type: ContentTypes.TEXT, text }],
  attachments,
  finish_reason: 'stop',
});
const saved = [
  ask(0, 'Sales by region?'),
  answer(0, 'The chart: \\ui{chart} and done.', [returned('reply-0', 'chart')]),
  ask(1, 'Again?'),
  answer(1, 'As before: \\ui{chart} and done.'),
];
const next = ask(2, 'And by month?');

const slots: ContentPartsSlots = {
  renderResource: ({ resource, messageId }) => (
    <figure aria-label={resource.resourceId} data-message={messageId} />
  ),
};

function serve(messages: TMessage[] = saved) {
  const routes: Partial<Record<string, unknown>> = {
    'GET /api/config': {},
    'GET /api/convos': {
      conversations: [{ conversationId: id, title: 'Sales' }],
      nextCursor: null,
    },
    'GET /api/agents': { data: [{ id: 'agent_analyst', name: 'Analyst' }], has_more: false },
    [`GET /api/messages/${id}`]: messages,
    [`GET /api/agents/chat/status/${id}`]: { active: false },
    'POST /api/agents/chat/agents': {
      streamId: id,
      conversationId: id,
      generationCreatedAt: 3000,
      generationProtocolVersion: 2,
    },
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const body = routes[`${init?.method ?? 'GET'} ${new URL(input).pathname}`];
    return {
      ok: body != null,
      status: body ? 200 : 404,
      headers: new Headers(),
      json: async () => body ?? {},
    };
  };
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
}

async function open(props: { slots?: ContentPartsSlots }) {
  render(
    <ChatPanel
      baseUrl="https://chat.example"
      sessionKey="session"
      headers={() => ({ Authorization: 'Bearer token' })}
      {...props}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Sales' }));
  await screen.findByText('Sales by region?');
}

const row = (messageId: string): HTMLElement => {
  const found = document.getElementById(messageId)?.closest('.message-render');
  if (!(found instanceof HTMLElement)) throw new Error(`No row ${messageId}`);
  return found;
};
const copyReply = (messageId: string) => {
  const name = /^com_ui_copy_to_clipboard$/;
  fireEvent.click(within(row(messageId)).getByRole('button', { name }));
  return jest.mocked(copy).mock.lastCall?.[0];
};

describe('ChatPanel with renderResource', () => {
  const XHR = globalThis.XMLHttpRequest;
  beforeEach(() => {
    Stream.opened = [];
    jest.mocked(copy).mockClear();
    localStorage.clear();
    Object.defineProperty(globalThis, 'XMLHttpRequest', { value: Stream, configurable: true });
    serve();
  });
  afterEach(() => {
    Object.defineProperty(globalThis, 'XMLHttpRequest', { value: XHR, configurable: true });
  });

  it('draws a saved chat’s resources, in the turn that returned one and in a later one', async () => {
    await open({ slots });
    const drawn = await screen.findAllByRole('figure', { name: 'chart' });
    expect(drawn.map((figure) => figure.dataset.message)).toEqual(['reply-0', 'reply-1']);
    expect(row('reply-0')).not.toHaveTextContent('\\ui');
  });

  it('copies a reply without its markers', async () => {
    await open({ slots });
    await screen.findAllByRole('figure', { name: 'chart' });
    expect(copyReply('reply-0')).toBe('The chart: and done.');
  });

  it('draws one that arrives after its marker, while the reply streams', async () => {
    await open({ slots });
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Analyst' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: next.text } });
    const send = screen.getByRole('button', { name: 'com_nav_send_message' });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    const write = (...frames: object[]) => act(async () => Stream.opened[0].write(...frames));
    const delta = (text: string) => ({
      event: 'on_message_delta',
      data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
    });
    await write(
      {
        created: true,
        message: { ...next, responseMessageId: 'reply-2' },
        turn: { responseMessageId: 'reply-2' },
      },
      {
        event: 'on_run_step',
        data: {
          id: 'step',
          runId: 'reply-2',
          index: 0,
          type: 'message_creation',
          stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
          usage: null,
        },
      },
      delta('By month: \\ui{mon'),
    );
    await waitFor(() => expect(row('reply-2')).toHaveTextContent('By month:'));
    expect(row('reply-2')).not.toHaveTextContent('\\ui');

    await write(delta('ths} so far'));
    await waitFor(() => expect(row('reply-2')).toHaveTextContent('By month: so far'));
    expect(screen.queryByRole('figure', { name: 'months' })).toBeNull();

    await write({ event: 'attachment', data: returned('reply-2', 'months') });
    expect(await screen.findByRole('figure', { name: 'months' })).toHaveAttribute(
      'data-message',
      'reply-2',
    );
  });

  it('offers no copy of a reply made of resources alone', async () => {
    const alone = answer(0, '\\ui{chart}', [returned('reply-0', 'chart')]);
    serve([ask(0, 'Sales by region?'), alone, ask(1, 'Again?'), answer(1, 'No.')]);
    await open({ slots });
    await screen.findByRole('figure', { name: 'chart' });
    const button = (messageId: string) =>
      within(row(messageId)).getByRole('button', { name: /^com_ui_copy_to_clipboard$/ });
    expect(button('reply-1')).toBeEnabled();
    expect(button('reply-0')).toBeDisabled();
  });

  it('keeps the markers, on screen and in a copy, without the slot', async () => {
    await open({});
    await waitFor(() => expect(row('reply-0')).toHaveTextContent('The chart: \\ui{chart}'));
    expect(copyReply('reply-0')).toBe('The chart: \\ui{chart} and done.');
  });
});
