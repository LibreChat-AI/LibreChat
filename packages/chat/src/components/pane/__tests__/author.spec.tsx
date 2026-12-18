/**
 * @jest-environment jsdom
 */
import { ContentTypes } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatPanelProps } from '../Panel';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanel } from '../Panel';

const id = 'author-chat';
const agent = {
  id: 'agent_analyst',
  name: 'Sales analyst',
  avatar: { filepath: 'https://chat.example/images/analyst.png', source: 'local' },
};
/** An avatar the LibreChat server stores itself, which it lists by its path there. */
const uploaded = '/images/0123456789abcdef01234567/agent-agent_analyst-avatar-1.png';
const prompt: TMessage = {
  messageId: 'prompt',
  conversationId: id,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Which region led?',
};
const reply: TMessage = {
  messageId: 'reply',
  conversationId: id,
  parentMessageId: prompt.messageId,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: agent.id,
  sender: agent.name,
  text: '',
  content: [{ type: ContentTypes.TEXT, text: 'North led.' }],
  finish_reason: 'stop',
};
const next: TMessage = {
  ...prompt,
  messageId: 'prompt-2',
  parentMessageId: reply.messageId,
  text: 'And the runner-up?',
};
const answer: TMessage = {
  ...reply,
  messageId: 'reply-2',
  parentMessageId: next.messageId,
  content: [{ type: ContentTypes.TEXT, text: 'West came second.' }],
};

let stored: TMessage[];
let listed: object[];
let running: object;
let started: object;
let calls: string[];

function serve() {
  calls = [];
  const routes: Partial<Record<string, () => unknown>> = {
    'GET /api/config': () => ({}),
    'GET /api/convos': () => ({
      conversations: [{ conversationId: id, title: 'Regions' }],
      nextCursor: null,
    }),
    'GET /api/agents': () => ({ data: listed, has_more: false }),
    [`GET /api/messages/${id}`]: () => stored,
    [`GET /api/agents/chat/status/${id}`]: () => running,
    'POST /api/agents/chat/agents': () => started,
    [`GET ${uploaded}`]: () => undefined,
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    calls.push(route);
    const body = routes[route];
    return {
      ok: body != null,
      status: body ? 200 : 404,
      headers: new Headers(),
      json: async () => body?.() ?? {},
      blob: async () => new Blob(['avatar'], { type: 'image/png' }),
    };
  };
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
}

const mount = (props?: Pick<ChatPanelProps, 'renderMessageIcon'>) =>
  render(
    <ChatPanel
      {...props}
      baseUrl="https://chat.example"
      sessionKey="session"
      headers={() => ({ Authorization: 'Bearer token' })}
    />,
  );

const open = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Regions' }));
  await screen.findByText(prompt.text);
};

const stream = async () => {
  await waitFor(() => expect(Stream.opened).toHaveLength(1));
  return (...frames: object[]) => act(async () => Stream.opened[0].write(...frames));
};

async function send(text: string) {
  fireEvent.click(screen.getByTestId('chat-agent-picker'));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: agent.name }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  const button = screen.getByRole('button', { name: 'com_nav_send_message' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return stream();
}

const newest = () => {
  const row = Array.from(document.querySelectorAll<HTMLElement>('.message-render')).pop();
  if (!row) throw new Error('No rows');
  return row;
};

/** Streamed words are drawn one element each, so the reply is read as a whole. */
const shows = (text: string) => waitFor(() => expect(newest()).toHaveTextContent(text));

/** The author the newest row shows: the name in its header, and what its icon draws. */
const author = () => {
  const row = newest();
  const images = Array.from(row.querySelectorAll('img'), (image) => image.getAttribute('src'));
  return {
    name: within(row)
      .getByRole('heading')
      .textContent?.replace(/^com_ui_response \d+: /, ''),
    icon: images[0] ?? row.querySelector('svg')?.getAttribute('class'),
  };
};

const created = (message: TMessage, response: string) => ({
  created: true,
  message: { ...message, responseMessageId: response },
  turn: { responseMessageId: response },
});
const step = {
  event: 'on_run_step',
  data: {
    id: 'step',
    runId: answer.messageId,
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
const final = (request: TMessage, response: TMessage) => ({
  final: true,
  conversation: { conversationId: id },
  requestMessage: request,
  responseMessage: response,
});

const real = { fetch: globalThis.fetch, xhr: globalThis.XMLHttpRequest };

beforeEach(() => {
  Stream.opened = [];
  stored = [prompt, reply];
  listed = [agent];
  running = { active: false };
  started = {
    streamId: id,
    conversationId: id,
    generationCreatedAt: 3000,
    generationProtocolVersion: 2,
  };
  localStorage.clear();
  serve();
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: Stream,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'fetch', { value: real.fetch, configurable: true });
  Object.defineProperty(globalThis, 'XMLHttpRequest', { value: real.xhr, configurable: true });
});

describe('the author of a reply in ChatPanel', () => {
  const analyst = { name: agent.name, icon: agent.avatar.filepath };

  it("shows the agent's name and avatar from the first frame through to the saved reply", async () => {
    mount();
    await open();
    expect(author()).toEqual(analyst);
    const write = await send(next.text);
    await write(created(next, answer.messageId));
    await screen.findByText(next.text);
    expect(document.querySelectorAll('.message-render')).toHaveLength(4);
    expect(author()).toEqual(analyst);

    await write(step, delta('West came'));
    await shows('West came');
    expect(author()).toEqual(analyst);

    stored = [prompt, reply, next, answer];
    const reads = calls.filter((call) => call === `GET /api/messages/${id}`).length;
    await write(final(next, answer));
    expect(author()).toEqual(analyst);
    await waitFor(() =>
      expect(calls.filter((call) => call === `GET /api/messages/${id}`)).toHaveLength(reads + 1),
    );
    await shows('West came second.');
    expect(author()).toEqual(analyst);
    /* The picker's own list names the agent: a turn asks the server for nothing more. */
    expect(calls.filter((call) => call.startsWith('GET /api/agents')).sort()).toEqual([
      'GET /api/agents',
      `GET /api/agents/chat/status/${id}`,
    ]);
  });

  it('reads an avatar stored on the server through the backend, once for every reply', async () => {
    listed = [{ ...agent, avatar: { filepath: uploaded, source: 'local' } }];
    mount();
    await open();
    const drawn = { name: agent.name, icon: `data:image/png;base64,${btoa('avatar')}` };
    await waitFor(() => expect(author()).toEqual(drawn));

    const write = await send(next.text);
    await write(created(next, answer.messageId));
    await screen.findByText(next.text);
    expect(author()).toEqual(drawn);
    stored = [prompt, reply, next, answer];
    await write(final(next, answer));
    await shows('West came second.');
    expect(author()).toEqual(drawn);
    expect(calls.filter((call) => call === `GET ${uploaded}`)).toHaveLength(1);
  });

  it("draws the host's icon from the first frame on, and the stock one where it has none", async () => {
    mount({
      renderMessageIcon: ({ iconData, agent }) =>
        iconData?.isCreatedByUser ? undefined : (
          <img src="https://host.example/mark.svg" alt={agent?.name ?? ''} />
        ),
    });
    await open();
    const marked = { name: agent.name, icon: 'https://host.example/mark.svg' };
    expect(author()).toEqual(marked);
    const write = await send(next.text);
    await write(created(next, answer.messageId));
    await screen.findByText(next.text);
    expect(author()).toEqual(marked);
    const [asked] = Array.from(document.querySelectorAll<HTMLElement>('.message-render'));
    expect(asked).toHaveTextContent(prompt.text ?? '');
    expect(asked.querySelector('img')).toBeNull();
    expect(asked.querySelector('svg')).not.toBeNull();
  });

  it('names the first reply of a new chat, which has no earlier one to go by', async () => {
    mount();
    const write = await send(prompt.text);
    await write(created(prompt, reply.messageId));
    await screen.findByText(prompt.text);
    expect(author()).toEqual(analyst);
  });

  it('names an agent the list does not hold as its earlier replies were stored', async () => {
    listed = [];
    stored = [prompt, { ...reply, sender: 'Retired analyst' }];
    mount();
    await open();
    const saved = author();
    expect(saved.name).toBe('Retired analyst');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate' }));
    const write = await stream();
    await write(
      { ...created(prompt, 'reply_'), turn: { responseMessageId: 'reply_', isRegenerate: true } },
      { ...step, data: { ...step.data, runId: 'reply_' } },
      delta('West led'),
    );
    await shows('West led');
    expect(author()).toEqual(saved);
  });

  it('does not name the picked agent as the writer of a reply another client started', async () => {
    started = { ...started, status: 'resumed' };
    mount();
    await open();
    const write = await send(next.text);
    await write(created(next, answer.messageId));
    await screen.findByText(next.text);
    expect(author().name).toBe('com_ui_agent');
  });

  describe('of a generation found running', () => {
    const snapshot = (model?: string) => ({
      sync: true,
      conversationId: id,
      resumeState: {
        runSteps: [step.data],
        conversationId: id,
        userMessage: next,
        responseMessageId: answer.messageId,
        aggregatedContent: [{ type: 'text', text: 'West so far' }],
        model,
      },
    });
    beforeEach(() => {
      running = {
        active: true,
        streamId: id,
        createdAt: 3000,
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
      };
    });

    it.each([
      ['which wrote the reply before it', agent.id],
      ['not the one which wrote the reply before it', 'agent_other'],
    ])('is the agent the snapshot names, %s', async (_name, earlier) => {
      stored = [prompt, { ...reply, model: earlier, sender: 'Earlier agent' }];
      mount();
      await open();
      const write = await stream();
      await write(snapshot(agent.id));
      await shows('West so far');
      expect(author()).toEqual(analyst);
      const rows = Array.from(document.querySelectorAll('.message-render'), (row) => row.id);
      expect(rows).toEqual([prompt, reply, next, answer].map((message) => message.messageId));
    });

    it('stays generic when nothing says who writes it, whoever wrote the reply before', async () => {
      mount();
      await open();
      const write = await stream();
      await write(snapshot());
      await shows('West so far');
      expect(author().name).toBe('com_ui_agent');
      expect(author().icon).not.toBe(agent.avatar.filepath);
    });
  });
});
