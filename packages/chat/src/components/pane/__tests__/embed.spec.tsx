/**
 * @jest-environment jsdom
 */
import { Fragment, StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatController } from '../controller';
import type { ChatPanelEvent } from '../events';
import type { ChatPanelProps } from '../Panel';
import type { ChatTarget } from '../target';
import { Stream } from '../../../__fixtures__/stream';
import { createChatController } from '../controller';
import { ChatPanel } from '../Panel';

const id = 'saved-chat';
const agent = { id: 'agent_analyst', name: 'Sales analyst' };
const analyst: ChatTarget = { endpoint: 'agents', agentId: agent.id };
const spec: ChatTarget = {
  endpoint: 'Team models',
  endpointType: 'custom',
  model: 'large',
  spec: 'general',
};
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
  text: 'North led.',
};

type Answer = { status?: number; body?: unknown };
type Call = { route: string; body?: Record<string, unknown> };
let routes: Record<string, Answer | undefined>;
let calls: Call[];
let events: ChatPanelEvent[];
const real = { fetch: globalThis.fetch, xhr: globalThis.XMLHttpRequest };

const begun = (conversationId: string): Answer => ({
  body: {
    streamId: conversationId,
    conversationId,
    generationCreatedAt: 3000,
    generationProtocolVersion: 2,
    status: 'started',
  },
});

beforeEach(() => {
  Stream.opened = [];
  calls = [];
  events = [];
  localStorage.clear();
  routes = {
    'GET /api/config': {
      body: { modelSpecs: { list: [{ name: 'general', label: 'General help' }] } },
    },
    'GET /api/convos': {
      body: { conversations: [{ conversationId: id, title: 'Regions' }], nextCursor: null },
    },
    [`GET /api/convos/${id}`]: {
      body: { conversationId: id, title: 'Regions', endpoint: 'agents', agent_id: agent.id },
    },
    'GET /api/agents': { body: { data: [agent], has_more: false } },
    [`GET /api/messages/${id}`]: { body: [prompt, reply] },
    [`GET /api/agents/chat/status/${id}`]: { body: { active: false } },
    'POST /api/agents/chat/agents': begun('new-chat'),
    'POST /api/agents/chat/Team%20models': begun('new-chat'),
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    const sent = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ route, body: sent });
    const answer = routes[route];
    const status = answer ? (answer.status ?? 200) : 404;
    return {
      ok: status < 400,
      status,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => answer?.body ?? {},
    };
  };
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: Stream,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'fetch', { value: real.fetch, configurable: true });
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: real.xhr,
    configurable: true,
    writable: true,
  });
});

const panel = (props: Partial<ChatPanelProps> = {}) => (
  <ChatPanel
    baseUrl="https://chat.example"
    sessionKey="session"
    headers={() => ({ Authorization: 'Bearer token' })}
    onEvent={(event) => void events.push(event)}
    {...props}
  />
);

const sends = () => calls.filter(({ route }) => /^POST \/api\/agents\/chat\/[^/]+$/.test(route));
const picker = () => screen.getByTestId('chat-agent-picker');
const button = () => screen.getByRole('button', { name: 'com_nav_send_message' });
const ready = (chat: ChatController) =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ targetStatus: 'ready', status: 'ready' }),
  );

async function send(text: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button());
  await waitFor(() => expect(sends()).toHaveLength(1));
  return sends()[0];
}

const frames = async (...written: object[]) => {
  await waitFor(() => expect(Stream.opened.length).toBeGreaterThan(0));
  await act(async () => Stream.opened[Stream.opened.length - 1].write(...written));
};

const first: TMessage = {
  ...prompt,
  messageId: 'first',
  conversationId: 'new-chat',
  text: 'Hello',
};
const created = {
  created: true,
  message: { ...first, responseMessageId: 'answer' },
  turn: { responseMessageId: 'answer' },
};
const final = {
  final: true,
  conversation: { conversationId: 'new-chat' },
  requestMessage: first,
  responseMessage: {
    ...reply,
    messageId: 'answer',
    conversationId: 'new-chat',
    parentMessageId: 'first',
  },
};
const kinds = () =>
  events.map((event) =>
    event.type === 'conversation'
      ? `${event.reason} ${event.conversationId} by ${event.origin}`
      : `${event.type} ${event.reason}`,
  );

describe('a new chat', () => {
  it('sends to the default target without a pick, on its own endpoint', async () => {
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat }));
    expect(await screen.findByRole('button', { name: /com_ui_select_agent, General help/ })).toBe(
      picker(),
    );
    const { route, body } = await send('Hello');
    expect(route).toBe('POST /api/agents/chat/Team%20models');
    expect(body).toMatchObject({ ...spec, text: 'Hello' });
    expect(body).not.toHaveProperty('agent_id');
  });

  it('reports its id once, when the turn runs, and keeps the transcript mounted', async () => {
    const chat = createChatController({ target: analyst });
    render(panel({ chat }));
    await send('Hello');
    expect(kinds()).toEqual([]);
    expect(chat.getSnapshot().conversationId).toBeNull();
    await frames(created);
    await waitFor(() => expect(kinds()).toEqual(['created new-chat by user']));
    expect(chat.getSnapshot()).toMatchObject({ conversationId: 'new-chat', status: 'running' });
    const row = document.querySelector('.message-render');
    expect(row).toHaveTextContent('Hello');
    routes['GET /api/messages/new-chat'] = {
      body: [first, final.responseMessage],
    };
    await frames(final);
    await waitFor(() => expect(chat.getSnapshot().status).toBe('ready'));
    expect(screen.getByText('North led.')).toBeVisible();
    expect(document.querySelector('.message-render')).toBe(row);
    expect(kinds()).toEqual(['created new-chat by user']);
  });

  it('reports no id for a first turn the server refuses, and moves off an agent that is gone', async () => {
    const chat = createChatController({ target: analyst, defaultTarget: spec });
    render(panel({ chat }));
    await ready(chat);
    routes['GET /api/agents'] = { body: { data: [], has_more: false } };
    await send('Hello');
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () => Stream.opened[0].fail({ status: 404, code: 'agent_not_found' }));
    await waitFor(() => expect(chat.getSnapshot().target).toEqual(spec));
    expect(chat.getSnapshot().conversationId).toBeNull();
    await waitFor(() => expect(kinds()).toEqual(['target fallback']));
  });

  it('falls back to the default before sending when the remembered agent is gone', async () => {
    const chat = createChatController({
      target: { endpoint: 'agents', agentId: 'agent_gone' },
      defaultTarget: spec,
    });
    render(panel({ chat }));
    await waitFor(() => expect(chat.getSnapshot()).toMatchObject({ target: spec }));
    await waitFor(() => expect(kinds()).toEqual(['target fallback']));
    expect(calls.map(({ route }) => route)).toContain('GET /api/agents/agent_gone');
  });

  it('keeps a remembered agent it could not check', async () => {
    routes['GET /api/agents/agent_unsure'] = { status: 503 };
    const unsure = { endpoint: 'agents', agentId: 'agent_unsure' };
    const chat = createChatController({ target: unsure, defaultTarget: spec });
    render(panel({ chat }));
    await ready(chat);
    expect(chat.getSnapshot().target).toEqual(unsure);
  });

  it('is named once the server has titled it', async () => {
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat }));
    await send('Hello');
    await frames(created);
    routes['GET /api/messages/new-chat'] = { body: [first, final.responseMessage] };
    const reads = () => calls.filter(({ route }) => route === 'GET /api/convos/new-chat').length;
    await frames(final);
    await waitFor(() => expect(reads()).toBe(1));
    routes['GET /api/convos/new-chat'] = {
      body: { conversationId: 'new-chat', title: 'New Chat', endpoint: 'Team models' },
    };
    await waitFor(() => expect(reads()).toBe(2), { timeout: 5000 });
    expect(chat.getSnapshot().title).toBeNull();
    const lists = () => calls.filter(({ route }) => route === 'GET /api/convos').length;
    const before = lists();
    routes['GET /api/convos/new-chat'] = {
      body: { conversationId: 'new-chat', title: 'Greetings', endpoint: 'Team models' },
    };
    await waitFor(() => expect(chat.getSnapshot().title).toBe('Greetings'), { timeout: 8000 });
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    expect(chat.getSnapshot().target).toEqual(spec);
  }, 20_000);
});

describe('a saved chat', () => {
  it('sends to its stored target without a pick', async () => {
    const chat = createChatController({ conversationId: id, defaultTarget: spec });
    render(panel({ chat }));
    await screen.findByText('North led.');
    await ready(chat);
    expect(chat.getSnapshot()).toMatchObject({ title: 'Regions', target: analyst });
    const { route, body } = await send('And then?');
    expect(route).toBe('POST /api/agents/chat/agents');
    expect(body).toMatchObject({ agent_id: agent.id, conversationId: id });
    expect(kinds()).toEqual([`opened ${id} by host`]);
  });

  it('sends to a stored spec, and not to the agent the server made up for it', async () => {
    routes[`GET /api/convos/${id}`] = {
      body: { ...spec, conversationId: id, title: 'Regions', agent_id: 'Team models__large' },
    };
    const chat = createChatController({ conversationId: id });
    render(panel({ chat }));
    await ready(chat);
    const { route, body } = await send('And then?');
    expect(route).toBe('POST /api/agents/chat/Team%20models');
    expect(body).toMatchObject(spec);
    expect(body).not.toHaveProperty('agent_id');
  });

  it.each(['a new turn', 'a rerun'])(
    'keeps the spec its agent was chosen through in %s',
    async (kind) => {
      const helper: ChatTarget = { ...analyst, spec: 'helper' };
      routes[`GET /api/convos/${id}`] = {
        body: {
          conversationId: id,
          title: 'Regions',
          endpoint: 'agents',
          agent_id: agent.id,
          spec: 'helper',
        },
      };
      const chat = createChatController({ conversationId: id });
      render(panel({ chat }));
      await ready(chat);
      expect(chat.getSnapshot().target).toEqual(helper);
      if (kind === 'a new turn') {
        await send('And then?');
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'com_ui_regenerate' }));
        await waitFor(() => expect(sends()).toHaveLength(1));
      }
      expect(sends()[0].body).toMatchObject({ agent_id: agent.id, spec: 'helper' });
    },
  );

  it('continues a paused run on what it ran on, not on a later pick', async () => {
    routes[`GET /api/convos/${id}`] = {
      body: { ...spec, conversationId: id, title: 'Regions', agent_id: 'Team models__large' },
    };
    routes[`GET /api/agents/chat/status/${id}`] = {
      body: {
        active: true,
        streamId: id,
        createdAt: 3000,
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
      },
    };
    routes['POST /api/agents/chat/resume'] = { body: { status: 'resuming', streamId: id } };
    const chat = createChatController({ conversationId: id });
    render(panel({ chat }));
    await frames(
      {
        created: true,
        message: { ...prompt, messageId: 'next', parentMessageId: 'reply' },
        turn: { responseMessageId: 'answer' },
      },
      {
        event: 'on_run_step',
        data: {
          id: 'step',
          runId: 'answer',
          index: 0,
          type: 'tool_calls',
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'ask', name: 'ask_user_question', args: '{}', type: 'tool_call' }],
          },
          usage: null,
        },
      },
      {
        event: 'on_pending_action',
        data: {
          actionId: 'pause',
          streamId: id,
          conversationId: id,
          responseMessageId: 'answer',
          createdAt: Date.now(),
          payload: {
            type: 'ask_user_question',
            tool_call_id: 'ask',
            question: {
              question: 'Which quarter?',
              options: [{ label: 'Last quarter', value: 'last' }],
            },
          },
        },
      },
    );
    await waitFor(() => expect(chat.getSnapshot().status).toBe('paused'));
    act(() => chat.select(analyst));
    fireEvent.click(await screen.findByRole('button', { name: /Last quarter/ }));
    const resumed = () => calls.find(({ route }) => route === 'POST /api/agents/chat/resume');
    await waitFor(() => expect(resumed()).toBeDefined());
    expect(resumed()?.body).toMatchObject({ ...spec, actionId: 'pause', conversationId: id });
    expect(resumed()?.body).not.toHaveProperty('agent_id');
  });

  it('is sent nothing while its agent is gone, until another is chosen', async () => {
    routes[`GET /api/convos/${id}`] = {
      body: { conversationId: id, title: 'Regions', endpoint: 'agents', agent_id: 'agent_gone' },
    };
    const chat = createChatController({ conversationId: id, defaultTarget: spec });
    render(panel({ chat }));
    await screen.findByText('North led.');
    await waitFor(() => expect(screen.getByText('com_ui_trace_agent_unavailable')).toBeVisible());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'And then?' } });
    expect(button()).toBeDisabled();
    act(() => chat.select(null));
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.queryByText('com_ui_trace_agent_unavailable')).toBeNull();
  });

  it('reads its target from its last reply where conversations cannot be read', async () => {
    const chat = createChatController({ conversationId: id, defaultTarget: spec });
    render(panel({ chat, extendBackend: () => ({ getConversation: undefined }) }));
    await ready(chat);
    expect(chat.getSnapshot()).toMatchObject({ title: 'Regions', target: analyst });
    expect(calls.map(({ route }) => route)).not.toContain(`GET /api/convos/${id}`);
  });

  it('reads an endpoint and model from its last reply there too, and the spec from its history row', async () => {
    const { endpoint, model } = spec;
    routes[`GET /api/messages/${id}`] = { body: [prompt, { ...reply, endpoint, model }] };
    routes['GET /api/convos'] = {
      body: {
        conversations: [{ conversationId: id, title: 'Regions', endpoint, model, spec: spec.spec }],
        nextCursor: null,
      },
    };
    const chat = createChatController({ conversationId: id, defaultTarget: analyst });
    render(panel({ chat, extendBackend: () => ({ getConversation: undefined }) }));
    await ready(chat);
    const { route, body } = await send('And then?');
    expect(route).toBe('POST /api/agents/chat/Team%20models');
    expect(body).toMatchObject(spec);
  });

  it('says when it does not exist', async () => {
    const chat = createChatController({ conversationId: 'missing' });
    render(panel({ chat }));
    await waitFor(
      () => expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: 'not_found' }),
      { timeout: 10_000 },
    );
  }, 15_000);

  it('opens from the history row and from the host alike', async () => {
    const chat = createChatController();
    render(panel({ chat }));
    fireEvent.click(await screen.findByRole('button', { name: 'Regions' }));
    await screen.findByText('North led.');
    act(() => chat.open(null));
    expect(screen.queryByText('North led.')).toBeNull();
    await waitFor(() => expect(kinds()).toEqual([`opened ${id} by user`, 'cleared null by host']));
  });
});

describe('the host', () => {
  it('lists its own choices above the agents, and hears of a pick', async () => {
    const chat = createChatController();
    render(panel({ chat, picker: { options: [{ target: spec, label: 'Plain chat' }] } }));
    fireEvent.click(picker());
    await screen.findByRole('menuitemradio', { name: agent.name });
    const items = screen.getAllByRole('menuitemradio').map(({ textContent }) => textContent);
    expect(items).toEqual(['Plain chat', agent.name]);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Plain chat' }));
    await waitFor(() => expect(picker()).toHaveAccessibleName('com_ui_select_agent, Plain chat'));
    expect(events).toEqual([{ type: 'target', target: spec, reason: 'user' }]);
  });

  it('replaces one call and keeps the others', async () => {
    const replaced = jest.fn(async () => ({
      conversations: [],
      nextCursor: null,
    }));
    const extendBackend = jest.fn(() => ({ listConversations: replaced, loadMessages: undefined }));
    const chat = createChatController({ conversationId: id });
    const view = render(panel({ chat, extendBackend }));
    await screen.findByText('North led.');
    expect(replaced).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Regions' })).toBeNull();
    view.rerender(panel({ chat, extendBackend: () => ({}) }));
    expect(extendBackend).toHaveBeenCalledTimes(1);
    expect(screen.getByText('North led.')).toBeVisible();
  });

  it('can draw its own history', async () => {
    render(panel({ history: false }));
    await screen.findByTestId('chat-agent-picker');
    expect(screen.queryByRole('region', { name: 'com_ui_chats' })).toBeNull();
    expect(calls.map(({ route }) => route)).not.toContain('GET /api/convos');
  });

  it('gets each event once in Strict Mode', async () => {
    const chat = createChatController({ conversationId: id });
    render(<StrictMode>{panel({ chat })}</StrictMode>);
    await ready(chat);
    expect(kinds()).toEqual([`opened ${id} by host`]);
  });

  it('finds the same chat in a panel mounted again', async () => {
    const chat = createChatController({ conversationId: id });
    const view = render(<Fragment key="docked">{panel({ chat })}</Fragment>);
    await ready(chat);
    view.rerender(<Fragment key="full">{panel({ chat })}</Fragment>);
    await screen.findByText('North led.');
    await ready(chat);
    expect(chat.getSnapshot().conversationId).toBe(id);
    expect(kinds()).toEqual([`opened ${id} by host`]);
  });

  it('gives the next account a fresh chat', async () => {
    const chat = createChatController({ conversationId: id, defaultTarget: spec });
    const view = render(panel({ chat }));
    await ready(chat);
    view.rerender(panel({ chat, sessionKey: 'another' }));
    await waitFor(() => expect(chat.getSnapshot()).toMatchObject({ conversationId: null }));
    expect(screen.queryByText('North led.')).toBeNull();
    expect(chat.getSnapshot()).toMatchObject({ title: null, target: spec });
  });
});
