/**
 * @jest-environment jsdom
 */
import { Fragment, StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatBackend } from '../../../core/transport/backend';
import type { Answer, Call } from '../../../__fixtures__/server';
import type { ChatController } from '../controller';
import type { ChatPanelEvent } from '../events';
import type { ChatPanelProps } from '../Panel';
import type { ChatTarget } from '../target';
import { Stream } from '../../../__fixtures__/stream';
import { serve } from '../../../__fixtures__/server';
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

let routes: Record<string, Answer | undefined>;
let calls: Call[];
let close: () => void;
let events: ChatPanelEvent[];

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
  events = [];
  localStorage.clear();
  routes = {
    'GET /api/config': {
      body: {
        modelSpecs: {
          list: [
            {
              name: 'general',
              label: 'General help',
              preset: {
                endpoint: 'Team models',
                model: 'small',
                maxOutputTokens: 900,
                codeApprovalMode: 'fullAccess',
              },
            },
          ],
        },
      },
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
  ({ calls, close } = serve(routes));
});

afterEach(() => close());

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
  events.flatMap((event) => {
    if (event.type !== 'conversation' && event.type !== 'target') return [];
    return event.type === 'conversation'
      ? `${event.reason} ${event.conversationId} by ${event.origin}`
      : `${event.type} ${event.reason}`;
  });

describe('a new chat', () => {
  it('sends to the default target without a pick, on its own endpoint', async () => {
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat, extendPayload: () => ({ codeApprovalMode: 'ask' }) }));
    expect(await screen.findByRole('button', { name: /com_ui_select_agent, General help/ })).toBe(
      picker(),
    );
    const { route, body } = await send('Hello');
    expect(route).toBe('POST /api/agents/chat/Team%20models');
    /* The spec's own settings go along; the target's fields win over them. */
    expect(body).toMatchObject({
      ...spec,
      maxOutputTokens: 900,
      text: 'Hello',
      codeApprovalMode: 'ask',
    });
    expect(body).not.toHaveProperty('agent_id');
  });

  it('sends without the settings of a spec when the config cannot be read', async () => {
    routes['GET /api/config'] = { status: 500 };
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat }));
    const { body } = await send('Hello');
    expect(body).toMatchObject({ ...spec, text: 'Hello' });
    expect(body).not.toHaveProperty('maxOutputTokens');
  });

  it('reports its id once, when the turn runs, and keeps the transcript mounted', async () => {
    const chat = createChatController({ target: analyst });
    render(panel({ chat }));
    const { body } = await send('Hello');
    /* The server saves the message under the id it was sent with. */
    const { messageId } = body as Pick<TMessage, 'messageId'>;
    const asked: TMessage = { ...first, messageId };
    expect(kinds()).toEqual([]);
    expect(chat.getSnapshot().conversationId).toBeNull();
    await frames({ ...created, message: asked });
    await waitFor(() => expect(kinds()).toEqual(['created new-chat by user']));
    expect(chat.getSnapshot()).toMatchObject({ conversationId: 'new-chat', status: 'running' });
    const row = document.querySelector('.message-render');
    expect(row).toHaveTextContent('Hello');
    routes['GET /api/messages/new-chat'] = {
      body: [asked, { ...final.responseMessage, parentMessageId: asked.messageId }],
    };
    await frames({ ...final, requestMessage: asked });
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

describe('a new chat left before it has a title', () => {
  const titled = (title: string) => ({
    body: { conversationId: 'new-chat', title, endpoint: 'Team models' },
  });
  const listed = (title: string) => ({
    body: {
      conversations: [
        { conversationId: 'new-chat', title },
        { conversationId: id, title: 'Regions' },
      ],
      nextCursor: null,
    },
  });
  const reads = () => calls.filter(({ route }) => route === 'GET /api/convos/new-chat').length;
  const leave = async () => {
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat }));
    await send('Hello');
    await frames(created);
    routes['GET /api/convos'] = listed('New Chat');
    act(() => void chat.open(id));
    await screen.findByText('North led.');
    return chat;
  };

  it('gets its name in the history once the server has one, and is then left alone', async () => {
    routes['GET /api/convos/new-chat'] = titled('New Chat');
    const chat = await leave();
    await screen.findByRole('button', { name: 'New Chat' });
    expect(reads()).toBe(1);
    routes['GET /api/convos/new-chat'] = titled('Greetings');
    routes['GET /api/convos'] = listed('Greetings');
    await screen.findByRole('button', { name: 'Greetings' }, { timeout: 5000 });
    expect(reads()).toBe(2);
    expect(chat.getSnapshot()).toMatchObject({ conversationId: id, title: 'Regions' });
    jest.useFakeTimers();
    await act(async () => void (await jest.advanceTimersByTimeAsync(3_600_000)));
    jest.useRealTimers();
    expect(reads()).toBe(2);
  }, 20_000);

  it('is asked about for a while only, also when the server does not have it yet', async () => {
    jest.useFakeTimers({ advanceTimers: true });
    await leave();
    await act(async () => void (await jest.advanceTimersByTimeAsync(3_600_000)));
    const asked = reads();
    expect(asked).toBeGreaterThan(5);
    expect(asked).toBeLessThan(60);
    await act(async () => void (await jest.advanceTimersByTimeAsync(3_600_000)));
    expect(reads()).toBe(asked);
    jest.useRealTimers();
  }, 30_000);

  it('is read anew when it is opened again, also after the panel stopped asking', async () => {
    jest.useFakeTimers({ advanceTimers: true });
    routes['GET /api/convos/new-chat'] = titled('New Chat');
    const chat = await leave();
    await act(async () => void (await jest.advanceTimersByTimeAsync(3_600_000)));
    jest.useRealTimers();
    routes['GET /api/convos/new-chat'] = titled('Greetings');
    routes['GET /api/messages/new-chat'] = { body: [first, final.responseMessage] };
    routes['GET /api/agents/chat/status/new-chat'] = { body: { active: false } };
    act(() => void chat.open('new-chat'));
    await waitFor(() => expect(chat.getSnapshot().title).toBe('Greetings'));
  }, 30_000);

  it('is not read again when it was named before the reader left', async () => {
    routes['GET /api/convos/new-chat'] = titled('Greetings');
    routes['GET /api/messages/new-chat'] = { body: [first, final.responseMessage] };
    const chat = createChatController({ defaultTarget: spec });
    render(panel({ chat }));
    await send('Hello');
    await frames(created, final);
    await waitFor(() => expect(chat.getSnapshot().title).toBe('Greetings'), { timeout: 8000 });
    const before = reads();
    act(() => void chat.open(id));
    await screen.findByText('North led.');
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 100))));
    expect(reads()).toBe(before);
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

  it('shows a question once when it starts to wait for the answer', async () => {
    routes[`GET /api/agents/chat/status/${id}`] = {
      body: {
        active: true,
        streamId: id,
        createdAt: 3000,
        generationCreatedAt: 3000,
        generationProtocolVersion: 2,
      },
    };
    const chat = createChatController({ conversationId: id });
    render(panel({ chat }));
    const question = { question: 'Which quarter?', options: [{ label: 'Last', value: 'last' }] };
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
            tool_calls: [
              {
                id: 'ask-once',
                name: 'ask_user_question',
                args: JSON.stringify(question),
                type: 'tool_call',
              },
            ],
          },
          usage: null,
        },
      },
    );
    expect(await screen.findByText('Which quarter?')).toBeVisible();
    expect(screen.getByText('com_ui_asking')).toBeVisible();
    await frames({
      event: 'on_pending_action',
      data: {
        actionId: 'pause-once',
        streamId: id,
        conversationId: id,
        responseMessageId: 'answer',
        createdAt: Date.now(),
        payload: { type: 'ask_user_question', tool_call_id: 'ask-once', question },
      },
    });
    await waitFor(() => expect(chat.getSnapshot().status).toBe('paused'));
    expect(await screen.findByRole('button', { name: /Last/ })).toBeVisible();
    expect(screen.getAllByText('Which quarter?')).toHaveLength(1);
    expect(screen.queryByText('com_ui_asking')).toBeNull();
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
    act(() => void chat.open(null));
    expect(screen.queryByText('North led.')).toBeNull();
    await waitFor(() => expect(kinds()).toEqual([`opened ${id} by user`, 'cleared null by host']));
  });
});

describe('the host', () => {
  it.each([{ baseUrl: 'https://next.example' }, { sessionKey: 'next-account' }])(
    'rejects stale feedback after changing the panel connection (%o)',
    async (next) => {
      const backends: ChatBackend[] = [];
      const extendBackend = (stock: ChatBackend) => {
        backends.push(stock);
        return {};
      };
      let completeHeaders!: (fields: Record<string, string>) => void;
      const held = new Promise<Record<string, string>>((resolve) => (completeHeaders = resolve));
      let hold = false;
      const view = render(
        panel({ extendBackend, headers: () => (hold ? held : { Authorization: 'Bearer first' }) }),
      );
      const original = backends[0];
      const target = { conversationId: id, messageId: reply.messageId };
      hold = true;
      const waiting = original.updateFeedback!(target, {});

      view.rerender(
        panel({ ...next, extendBackend, headers: () => ({ Authorization: 'Bearer next' }) }),
      );
      completeHeaders({ Authorization: 'Bearer next' });
      await expect(waiting).rejects.toMatchObject({ code: 'ERR_HEADERS' });
      await expect(original.updateFeedback!(target, {})).rejects.toMatchObject({
        code: 'ERR_HEADERS',
      });
      expect(calls.some(({ route }) => route.endsWith('/feedback'))).toBe(false);
    },
  );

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
