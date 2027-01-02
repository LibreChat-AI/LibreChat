/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { Answer } from '../../../__fixtures__/server';
import { Stream } from '../../../__fixtures__/stream';
import { createChatController } from '../controller';
import { serve } from '../../../__fixtures__/server';
import { ChatPanel } from '../Panel';

const id = 'saved-chat';
const agent = 'agent_analyst';
const ask = (name: string, parentMessageId: string, text = `Question ${name}`): TMessage => ({
  messageId: name,
  conversationId: id,
  parentMessageId,
  isCreatedByUser: true,
  text,
});
const answer = (name: string, parentMessageId: string, text = `Answer ${name}`): TMessage => ({
  ...ask(name, parentMessageId, text),
  isCreatedByUser: false,
  endpoint: 'agents',
  model: agent,
  sender: 'Analyst',
});
/** Five turns under the first of two answers, the older one. */
const chat: TMessage[] = [
  ask('q1', '00000000-0000-0000-0000-000000000000'),
  answer('a1', 'q1'),
  answer('b1', 'q1'),
  ask('q2', 'a1'),
  answer('a2', 'q2'),
  ask('q3', 'a2'),
  answer('a3', 'q3'),
  ask('q4', 'a3'),
  answer('a4', 'q4'),
  ask('q5', 'a4'),
  { ...answer('a5', 'q5'), finish_reason: 'length' },
];
const older = ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4', 'a4', 'q5', 'a5'];
const started: Answer = {
  body: {
    streamId: id,
    conversationId: id,
    generationCreatedAt: 3000,
    generationProtocolVersion: 2,
    status: 'started',
  },
};

let saved: TMessage[];
let routes: Record<string, Answer | undefined>;
let server: ReturnType<typeof serve>;
beforeEach(() => {
  saved = chat;
  routes = {
    'GET /api/config': { body: {} },
    'GET /api/convos': { body: { conversations: [], nextCursor: null } },
    [`GET /api/convos/${id}`]: {
      body: { conversationId: id, title: 'Turns', endpoint: 'agents', agent_id: agent },
    },
    'GET /api/agents': { body: { data: [{ id: agent, name: 'Analyst' }] } },
    [`GET /api/messages/${id}`]: {
      get body() {
        return saved;
      },
    },
    [`GET /api/agents/chat/status/${id}`]: { body: { active: false } },
    'POST /api/agents/chat/agents': started,
    'POST /api/agents/chat/abort': { body: { success: true, aborted: id } },
  };
  server = serve(routes);
});
afterEach(() => server.close());

const bodies = () => screen.queryAllByTestId('message-body').map((body) => body.textContent ?? '');
/** The messages on the page, each by the name in its text. */
const names = () => bodies().map((text) => /(?:Question|Answer) (\w+)/.exec(text)?.[1] ?? text);
const rowOf = (text: string): HTMLElement => {
  const row = screen.getByText(text).closest('.message-render');
  if (!(row instanceof HTMLElement)) throw new Error(`No row holds "${text}"`);
  return row;
};
const press = (text: string, name: string) =>
  fireEvent.click(within(rowOf(text)).getByRole('button', { name }));

/** Opens the chat on its older first answer, the branch that holds every turn. */
async function open() {
  const controller = createChatController({ conversationId: id });
  const { container } = render(
    <ChatPanel
      baseUrl="https://chat.example"
      headers={() => ({})}
      sessionKey="reader"
      chat={controller}
    />,
  );
  await screen.findByText('Answer b1');
  await waitFor(() =>
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );
  press('Answer b1', 'com_ui_previous_sibling');
  await waitFor(() => expect(names()).toEqual(older));
  return container;
}

/** Every list of messages the page held, one after another, from here on. */
function record(page: HTMLElement) {
  const steps: string[][] = [];
  const observer = new MutationObserver(() => {
    const now = names();
    if (now.join() !== steps[steps.length - 1]?.join()) steps.push(now);
  });
  observer.observe(page, { subtree: true, childList: true, characterData: true });
  return steps;
}

const requests = () => server.calls.filter(({ route }) => route.startsWith('POST'));
const body = () => {
  const sent = requests()[0]?.body;
  if (sent == null || typeof sent !== 'object') throw new Error('Nothing was sent');
  return sent as Partial<TMessage>;
};
const gate = () => {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
};
const write = (...frames: object[]) => act(async () => Stream.opened[0].write(...frames));
const opened = () => waitFor(() => expect(Stream.opened).toHaveLength(1));
const step = {
  event: 'on_run_step',
  data: {
    id: 'step',
    runId: 'new',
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
  terminalStatus: 'complete',
  conversation: { conversationId: id },
  requestMessage: request,
  responseMessage: response,
});

type Rerun = {
  /** What the reader does. */
  start: () => void;
  /** The messages above the new ones, which stay. */
  above: string[];
  /** What sits in the reply slot before the server streams the new answer. */
  beforeStream?: string;
  /** The prompt that is answered, as the server has it. */
  asked: () => TMessage;
  turn?: object;
};

const edit = (text: string) => {
  press('Question q2', 'com_ui_edit');
  const editor = within(screen.getByRole('region', { name: 'com_ui_edit_message' }));
  fireEvent.change(editor.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(editor.getByRole('button', { name: 'com_ui_update_rerun' }));
};
const reruns: [string, Rerun][] = [
  [
    'the first answer of five, regenerated',
    {
      start: () => press('Answer a1', 'com_ui_regenerate'),
      above: ['q1'],
      asked: () => chat[0],
      turn: { isRegenerate: true },
    },
  ],
  [
    'the last answer, continued',
    {
      start: () => press('Answer a5', 'com_ui_continue'),
      above: older.slice(0, -1),
      beforeStream: 'a5',
      asked: () => chat[9],
      turn: { isRegenerate: true, isContinued: true, sourceMessageId: 'a5_' },
    },
  ],
  [
    'an earlier prompt, edited and sent again',
    {
      start: () => edit('Question edited'),
      above: ['q1', 'a1', 'edited'],
      asked: () => ask(String(body().messageId), 'a1', 'Question edited'),
    },
  ],
];

describe('a turn that branches off', () => {
  it.each(reruns)(
    'shows its own branch alone, at every step, for %s',
    async (_name, { start, above, beforeStream = '', asked, turn }) => {
      const answered = gate();
      routes['POST /api/agents/chat/agents'] = { ...started, held: answered.held };
      const steps = record(await open());
      start();
      await waitFor(() => expect(requests()).toHaveLength(1));
      /* Before the server says anything: Regenerate and Edit draw an empty reply, while Continue
         keeps the cut-off text in place until the new stream starts. */
      expect(names()).toEqual([...above, beforeStream]);
      const from = steps.findIndex((shown) => shown.join() === [...above, beforeStream].join());

      await act(async () => answered.release());
      await opened();
      const request = asked();
      await write({
        created: true,
        message: request,
        turn: { responseMessageId: 'new', ...turn },
      });
      expect(names()).toEqual([...above, beforeStream]);
      await write(step, delta('Answer '));
      await write(delta('new'));
      await waitFor(() => expect(names()).toEqual([...above, 'new']));
      const response = answer('new', request.messageId);
      saved = [...chat, ...(chat.includes(request) ? [] : [request]), response];
      await write(final(request, response));
      await waitFor(() =>
        expect(
          within(rowOf('Answer new')).getByRole('button', { name: 'com_ui_regenerate' }),
        ).toBeVisible(),
      );
      expect(names()).toEqual([...above, 'new']);

      const gone = older.filter((name) => !above.includes(name) && name !== beforeStream);
      const back = steps.slice(from).filter((shown) => shown.some((name) => gone.includes(name)));
      expect(back).toEqual([]);
      expect(steps.slice(from).flat()).not.toContain('b1');
    },
  );

  it('keeps an older cut-off reply visible on Continue without flashing its sibling branch, and restores on 400 or 500', async () => {
    for (const status of [400, 500]) {
      saved = [chat[0], { ...chat[1], finish_reason: 'length' }, chat[2]];
      const answered = gate();
      routes['POST /api/agents/chat/agents'] = { status, body: {}, held: answered.held };
      const controller = createChatController({ conversationId: id });
      const { container } = render(
        <ChatPanel
          baseUrl="https://chat.example"
          headers={() => ({})}
          sessionKey="reader"
          chat={controller}
        />,
      );
      await screen.findByText('Answer b1');
      await waitFor(() =>
        expect(controller.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
      );
      press('Answer b1', 'com_ui_previous_sibling');
      await waitFor(() => expect(names()).toEqual(['q1', 'a1']));

      const steps = record(container);
      press('Answer a1', 'com_ui_continue');
      await waitFor(() => expect(requests()).toHaveLength(1));
      expect(names()).toEqual(['q1', 'a1']);

      await act(async () => answered.release());
      await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
      expect(names()).toEqual(['q1', 'a1']);
      expect(
        within(rowOf('Answer a1')).getByRole('button', { name: 'com_ui_continue' }),
      ).toBeVisible();
      expect(steps.flat()).not.toContain('b1');
      document.body.innerHTML = '';
      server.calls.length = 0;
    }
  });

  it('keeps the prompt of an edit in one row from the click to the end', async () => {
    const answered = gate();
    routes['POST /api/agents/chat/agents'] = { ...started, held: answered.held };
    await open();
    edit('Question edited');
    await waitFor(() => expect(requests()).toHaveLength(1));
    const row = rowOf('Question edited');
    expect(body()).toMatchObject({
      parentMessageId: 'a1',
      text: 'Question edited',
      overrideUserMessageId: `${body().messageId}__0`,
    });
    await act(async () => answered.release());
    await opened();
    const request = ask(String(body().messageId), 'a1', 'Question edited');
    await write({ created: true, message: request, turn: { responseMessageId: 'new' } });
    const response = answer('new', request.messageId);
    saved = [...chat, request, response];
    await write(final(request, response));
    await waitFor(() => expect(names()).toEqual(['q1', 'a1', 'edited', 'new']));
    expect(rowOf('Question edited')).toBe(row);
  });

  it.each<[string, Answer, string]>([
    ['the server refuses it', { status: 400 }, 'com_ui_chat_rerun_failed'],
    [
      'the connection fails before the server answers',
      { status: 502 },
      'com_ui_chat_connection_lost',
    ],
  ])('comes off again when %s, on the answer that was shown', async (_name, failure, notice) => {
    const answered = gate();
    routes['POST /api/agents/chat/agents'] = { ...failure, held: answered.held };
    await open();
    press('Answer a1', 'com_ui_regenerate');
    await waitFor(() => expect(requests()).toHaveLength(1));
    expect(names()).toEqual(['q1', '']);
    await act(async () => answered.release());

    expect(await screen.findByRole('alert')).toHaveTextContent(notice);
    expect(names()).toEqual(older);
    const branches = within(rowOf('Answer a1')).getByRole('navigation', {
      name: 'com_ui_sibling_navigation',
    });
    expect(within(branches).getByRole('status')).toHaveTextContent('1 / 2');
  });

  it('comes off again when the stream drops before its first frame', async () => {
    await open();
    press('Answer a1', 'com_ui_regenerate');
    await opened();
    await act(async () => void Stream.opened[0].dispatchEvent(new Event('error')));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_connection_lost');
    expect(names()).toEqual(older);
  });

  it('comes off again when the server takes it and fails before it runs', async () => {
    await open();
    press('Answer a1', 'com_ui_regenerate');
    await opened();
    await act(async () => void Stream.opened[0].fail({ message: 'No model' }));
    await waitFor(() => expect(names()).toEqual(older));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_chat_rerun_failed');
  });

  it('opens a refused edit in its editor, on the branch it was written in', async () => {
    routes['POST /api/agents/chat/agents'] = { status: 400 };
    await open();
    edit('Question edited');
    const editor = within(await screen.findByRole('region', { name: 'com_ui_edit_message' }));
    expect(editor.getByRole('textbox')).toHaveValue('Question edited');
    expect(editor.getByRole('alert')).toHaveTextContent('com_ui_composer_send_failed');
    const shown = names();
    expect(shown).toHaveLength(older.length);
    expect(shown.filter((name) => older.includes(name))).toEqual(
      older.filter((name) => name !== 'q2'),
    );
  });

  it.each<[string, TMessage[], string[]]>([
    ['nothing', [], older],
    ['a first part of the reply', [answer('new', 'q1')], ['q1', 'new']],
  ])(
    'shows what is saved when the reader stops it before the server answers: %s',
    async (_name, kept, shown) => {
      const answered = gate();
      routes['POST /api/agents/chat/agents'] = { ...started, held: answered.held };
      const status = { active: true, streamId: id, createdAt: 3000 };
      await open();
      press('Answer a1', 'com_ui_regenerate');
      await waitFor(() => expect(requests()).toHaveLength(1));
      routes[`GET /api/agents/chat/status/${id}`] = { body: status };
      saved = [...chat, ...kept];
      fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));

      await waitFor(() => expect(requests()).toHaveLength(3));
      expect(requests().slice(1)).toEqual([
        { route: 'POST /api/agents/chat/abort', body: { conversationId: id } },
        {
          route: 'POST /api/agents/chat/abort',
          body: { conversationId: id, streamId: id, generationCreatedAt: 3000 },
        },
      ]);
      const last = `Answer ${shown[shown.length - 1]}`;
      expect(
        await within(await screen.findByText(last).then(() => rowOf(last))).findByRole('button', {
          name: 'com_ui_regenerate',
        }),
      ).toBeVisible();
      await waitFor(() => expect(names()).toEqual(shown));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(Stream.opened).toHaveLength(0);
    },
  );

  it.each([
    ['before it runs', false],
    ['once it runs', true],
  ])('leaves what is saved when the reader stops it %s', async (_name, runs) => {
    await open();
    press('Answer a1', 'com_ui_regenerate');
    await opened();
    if (runs) {
      await write({
        created: true,
        message: chat[0],
        turn: { responseMessageId: 'new', isRegenerate: true },
      });
    }
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    await write({
      final: true,
      aborted: true,
      earlyAbort: true,
      conversation: null,
      requestMessage: chat[0],
      responseMessage: null,
    });
    await waitFor(() => expect(names()).toEqual(older));
    expect(
      await within(rowOf('Answer a1')).findByRole('button', { name: 'com_ui_regenerate' }),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
