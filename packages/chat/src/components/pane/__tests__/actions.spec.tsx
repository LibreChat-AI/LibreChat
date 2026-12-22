/**
 * @jest-environment jsdom
 */
import { join } from 'node:path';
import copy from 'copy-to-clipboard';
import { readFileSync } from 'node:fs';
import { Constants, ContentTypes } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatPanelProps } from '../Panel';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanel } from '../Panel';

jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn(() => true) }));

/** Set by a test to build the panel's backend as a host's own `ChatBackend` written before
 *  `updateMessage` and `updateFeedback` existed. */
let mockBare = false;
jest.mock('../../../core/transport/backend', () => {
  const actual: typeof import('../../../core/transport/backend') = jest.requireActual(
    '../../../core/transport/backend',
  );
  return {
    ...actual,
    createChatBackend: (...args: Parameters<typeof actual.createChatBackend>) => {
      const backend = actual.createChatBackend(...args);
      if (!mockBare) return backend;
      const { updateMessage: _message, updateFeedback: _feedback, ...rest } = backend;
      return rest;
    },
  };
});

type Gallery = { conversationId: string; title: string; messages: TMessage[] };

const gallery: Gallery = JSON.parse(
  readFileSync(join(__dirname, '../../../__fixtures__/gallery.json'), 'utf8'),
);
const [prompt, reply] = gallery.messages;
const id = gallery.conversationId;

/** A reply written later beside `reply`, as a regeneration stores it. */
const second: TMessage = {
  ...reply,
  messageId: 'gallery-reply-2',
  content: [{ type: ContentTypes.TEXT, text: 'North led, then West.' }],
  createdAt: '2026-11-24T12:01:00.000Z',
};

/** `reply` as a run that reached its own end stores it: nothing is left to continue. */
const finished: TMessage = { ...reply, finish_reason: 'stop' };

/** A server answer; `pending` holds it until the test settles it. */
type Answer = { status?: number; body?: unknown; pending?: Promise<void> };
type Call = { method: string; path: string; body: unknown };

/** The panel's server: answers by `METHOD /path`, a GET by path alone, and records each call. */
function serve(routes: Record<string, Answer | (() => Answer)>) {
  const calls: Call[] = [];
  const fetch = jest.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = new URL(input).pathname;
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const found = routes[`${method} ${path}`] ?? (method === 'GET' ? routes[path] : undefined);
    const answer = typeof found === 'function' ? found() : found;
    await answer?.pending;
    const status = answer?.status ?? (answer ? 200 : 404);
    return {
      ok: status < 400,
      status,
      headers: new Headers(),
      json: async () => answer?.body ?? {},
    };
  });
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  return calls;
}

/** The stored conversation, which a test replaces once the server has run a turn. */
let stored: TMessage[];

function routes(extra: Record<string, Answer | (() => Answer)> = {}) {
  return serve({
    '/api/config': { body: { interface: { feedback: true } } },
    '/api/convos': {
      body: { conversations: [{ conversationId: id, title: gallery.title }], nextCursor: null },
    },
    '/api/agents': {
      body: { data: [{ id: 'fixture-agent', name: 'Sales analyst' }], has_more: false },
    },
    [`/api/messages/${id}`]: () => ({ body: stored }),
    [`/api/agents/chat/status/${id}`]: { body: { active: false } },
    ...extra,
  });
}

/** A start the server ran to the end before the panel attached, so the panel reloads the turn. */
const settled: Answer = {
  body: { status: 'settled', conversationId: id, generationProtocolVersion: 2 },
};

function mount(props: Partial<ChatPanelProps> = {}) {
  return render(
    <div style={{ height: 600 }}>
      <ChatPanel
        baseUrl="https://chat.example"
        sessionKey="session"
        headers={() => ({ Authorization: 'Bearer token' })}
        {...props}
      />
    </div>,
  );
}

async function open() {
  fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
  await screen.findByText(prompt.text);
}

const rowOf = (text: string): HTMLElement => {
  const row = screen.getByText(text).closest('.message-render');
  if (!(row instanceof HTMLElement)) throw new Error(`No row holds "${text}"`);
  return row;
};
const promptRow = () => rowOf(prompt.text);
/** The prompt's row by its id, whatever text it holds now. */
const promptById = () => {
  const row = document.getElementById(prompt.messageId);
  if (!row) throw new Error('No prompt row');
  return row;
};
const replyRow = () => rowOf("I'll query last quarter's revenue by region.");
/** The reply's row by its id, however its body draws while a turn runs. */
const replyById = () => {
  const row = document.getElementById(reply.messageId)?.closest('.message-render');
  if (!(row instanceof HTMLElement)) throw new Error('No reply row');
  return row;
};
const editor = () => screen.getByRole('region', { name: 'com_ui_edit_message' });

const deferred = () => {
  let settle = (): void => undefined;
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { pending, settle };
};

const RealXHR = globalThis.XMLHttpRequest;
afterEach(() => {
  globalThis.XMLHttpRequest = RealXHR;
});

beforeEach(() => {
  mockBare = false;
  Stream.opened = [];
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: Stream,
    configurable: true,
    writable: true,
  });
  localStorage.clear();
  stored = gallery.messages;
  jest.mocked(copy).mockClear();
});

describe('ChatPanel message actions', () => {
  it("offers a prompt LibreChat's copy and edit, and no reply-only control", async () => {
    routes();
    mount();
    await open();
    const row = within(promptRow());
    expect(row.getByRole('button', { name: 'com_ui_copy_to_clipboard' })).toBeVisible();
    expect(row.getByRole('button', { name: 'com_ui_edit' })).toBeVisible();
    expect(row.queryByRole('button', { name: 'com_ui_regenerate' })).toBeNull();
    expect(row.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
  });

  it("offers a reply LibreChat's copy, regenerate and rating, and no edit of its parts", async () => {
    routes();
    mount();
    await open();
    const row = within(replyRow());
    expect(row.getByRole('button', { name: 'com_ui_copy_to_clipboard' })).toBeVisible();
    expect(row.getByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
    expect(row.queryByRole('button', { name: 'com_ui_edit' })).toBeNull();
    fireEvent.click(row.getByRole('button', { name: 'com_ui_more_options' }));
    expect(await screen.findByRole('menuitem', { name: 'com_ui_feedback_positive' })).toBeVisible();
  });

  it.each([
    ['text alone', { content: undefined, text: 'West led. \\ui{a} Write `\\ui{a}`.' }],
    [
      'content parts',
      {
        text: '',
        content: [{ type: ContentTypes.TEXT as const, text: 'West led. \\ui{a} Write `\\ui{a}`.' }],
      },
    ],
  ])('copies a reply of %s without the marker of a resource it draws', async (_name, saved) => {
    stored = [
      { ...prompt, text: 'Draw \\ui{a}' },
      { ...reply, ...saved },
    ];
    routes();
    mount({ slots: { renderResource: () => <i>chart</i> } });
    fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
    await waitFor(() => expect(document.getElementById(reply.messageId)).not.toBeNull());
    const copyOf = (row: HTMLElement) =>
      fireEvent.click(within(row).getByRole('button', { name: 'com_ui_copy_to_clipboard' }));
    copyOf(replyById());
    expect(copy).toHaveBeenLastCalledWith('West led. Write `\\ui{a}`.', { format: 'text/plain' });
    copyOf(promptById());
    expect(copy).toHaveBeenLastCalledWith('Draw \\ui{a}', { format: 'text/plain' });
  });

  it('copies a prompt and a reply as their text', async () => {
    routes();
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_copy_to_clipboard' }));
    expect(copy).toHaveBeenLastCalledWith(prompt.text, { format: 'text/plain' });
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_copy_to_clipboard' }));
    expect(copy).toHaveBeenLastCalledWith(
      expect.stringContaining("I'll query last quarter's revenue by region."),
      { format: 'text/plain' },
    );
    expect(
      within(replyRow()).getByRole('button', { name: 'com_ui_copied_to_clipboard' }),
    ).toBeVisible();
  });

  it('regenerates a reply as a new branch and steps between the two', async () => {
    const calls = routes({
      'POST /api/agents/chat/agents': () => {
        stored = [...gallery.messages, second];
        return settled;
      },
    });
    mount();
    await open();
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_regenerate' }));

    expect(await screen.findByText('North led, then West.')).toBeVisible();
    const start = calls.find((call) => call.method === 'POST');
    expect(start?.body).toMatchObject({
      endpoint: 'agents',
      agent_id: 'fixture-agent',
      conversationId: id,
      text: prompt.text,
      parentMessageId: Constants.NO_PARENT,
      isRegenerate: true,
      overrideParentMessageId: prompt.messageId,
      responseMessageId: `${reply.messageId}_`,
    });

    const branches = within(rowOf('North led, then West.')).getByRole('navigation', {
      name: 'com_ui_sibling_navigation',
    });
    expect(within(branches).getByRole('status')).toHaveTextContent('2 / 2');
    fireEvent.click(within(branches).getByRole('button', { name: 'com_ui_previous_sibling' }));
    expect(await screen.findByText("I'll query last quarter's revenue by region.")).toBeVisible();
    expect(screen.queryByText('North led, then West.')).toBeNull();
    const back = within(replyRow()).getByRole('navigation', { name: 'com_ui_sibling_navigation' });
    expect(within(back).getByRole('status')).toHaveTextContent('1 / 2');
    expect(within(back).getByRole('button', { name: 'com_ui_previous_sibling' })).toBeDisabled();
    fireEvent.click(within(back).getByRole('button', { name: 'com_ui_next_sibling' }));
    expect(await screen.findByText('North led, then West.')).toBeVisible();
  });

  it('holds the rerun while a regeneration starts, and says when it fails', async () => {
    const start = deferred();
    routes({
      'POST /api/agents/chat/agents': { status: 400, body: {}, pending: start.pending },
    });
    mount();
    await open();
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_regenerate' }));

    await waitFor(() =>
      expect(within(replyById()).queryByRole('button', { name: 'com_ui_regenerate' })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: 'com_nav_stop_generating' })).toBeVisible();

    await act(async () => start.settle());
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_rerun_failed');
    expect(screen.getByText(prompt.text)).toBeVisible();
    expect(within(replyById()).getByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
  });

  it('offers to continue a reply that was cut off, and never a prompt', async () => {
    routes();
    mount();
    await open();
    expect(within(replyRow()).getByRole('button', { name: 'com_ui_continue' })).toBeVisible();
    expect(within(promptRow()).queryByRole('button', { name: 'com_ui_continue' })).toBeNull();
  });

  it.each<[string, () => TMessage[]]>([
    ['finished on its own', () => [prompt, finished]],
    ['says nothing of how it ended', () => [prompt, { ...reply, finish_reason: undefined }]],
    [
      'stopped at the tool call limit, which has its own controls',
      () => [prompt, { ...reply, finish_reason: String(Constants.TOOL_CALL_LIMIT_FINISH_REASON) }],
    ],
    [
      'has no prompt to replay',
      () => [prompt, { ...reply, parentMessageId: prompt.parentMessageId }],
    ],
    [
      'is no longer the last message',
      () => [
        ...gallery.messages,
        { ...prompt, messageId: 'later', parentMessageId: reply.messageId, text: 'And East?' },
      ],
    ],
  ])('offers no continue on a reply that %s', async (_name, messages) => {
    stored = messages();
    routes();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
    await waitFor(() => expect(replyRow()).toBeVisible());
    expect(
      within(replyRow()).getByRole('button', { name: 'com_ui_copy_to_clipboard' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();
  });

  it('leaves out continue alone when the host turns it off', async () => {
    routes();
    mount({ messageActions: { continue: false } });
    await open();
    expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();
    expect(within(replyRow()).getByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
  });

  it('continues a cut-off reply as LibreChat does: streamed in its place, stored beside it', async () => {
    const file = { file_id: 'brief', filename: 'brief.txt', type: 'text/plain' };
    const asked: TMessage = {
      ...prompt,
      files: [file],
      quotes: ['Last quarter'],
      manualSkills: ['sales'],
    };
    const continued: TMessage = {
      ...second,
      finish_reason: 'stop',
      content: [{ type: ContentTypes.TEXT, text: 'East shrank because of churn.' }],
    };
    stored = [asked, reply];
    const calls = routes({
      'POST /api/agents/chat/agents': {
        body: {
          streamId: id,
          conversationId: id,
          generationCreatedAt: 3000,
          generationProtocolVersion: 2,
        },
      },
    });
    mount();
    await open();
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_continue' }));

    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      endpoint: 'agents',
      agent_id: 'fixture-agent',
      conversationId: id,
      text: prompt.text,
      parentMessageId: Constants.NO_PARENT,
      files: [file],
      quotes: ['Last quarter'],
      manualSkills: ['sales'],
      isEdited: true,
      isContinued: true,
      isRegenerate: true,
      overrideParentMessageId: prompt.messageId,
      responseMessageId: `${reply.messageId}_`,
    });
    expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();

    const runId = continued.messageId;
    act(() =>
      Stream.opened[0].write(
        {
          created: true,
          message: asked,
          turn: {
            responseMessageId: runId,
            sourceMessageId: `${reply.messageId}_`,
            isRegenerate: true,
            isContinued: true,
          },
        },
        {
          event: 'on_run_step',
          data: {
            id: 'step',
            runId,
            index: 0,
            type: 'message_creation',
            stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
            usage: null,
          },
        },
        {
          event: 'on_message_delta',
          data: { id: 'step', delta: { content: [{ type: 'text', text: 'East shrank' }] } },
        },
      ),
    );
    /* Read from the body: streamed words fade in, each in an element of its own. */
    await waitFor(() =>
      expect(screen.getAllByTestId('message-body')[1]).toHaveTextContent('East shrank'),
    );
    /* The thread shows the answer being written where the cut-off one was, under one prompt. */
    expect(screen.queryByText("I'll query last quarter's revenue by region.")).toBeNull();
    expect(screen.getAllByText(prompt.text)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();

    stored = [asked, reply, continued];
    act(() =>
      Stream.opened[0].write({
        final: true,
        terminalStatus: 'complete',
        requestMessage: asked,
        responseMessage: continued,
        conversation: { conversationId: id },
      }),
    );
    expect(await screen.findByText('East shrank because of churn.')).toBeVisible();
    const row = within(rowOf('East shrank because of churn.'));
    expect(await row.findByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
    expect(row.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();
    expect(
      within(row.getByRole('navigation', { name: 'com_ui_sibling_navigation' })).getByRole(
        'status',
      ),
    ).toHaveTextContent('2 / 2');

    /* The cut-off reply is kept as it was, one branch back, and can still be continued. */
    fireEvent.click(row.getByRole('button', { name: 'com_ui_previous_sibling' }));
    expect(await screen.findByText("I'll query last quarter's revenue by region.")).toBeVisible();
    expect(within(replyRow()).getByRole('button', { name: 'com_ui_continue' })).toBeVisible();
  });

  it('continues the branch on show, and moves to the new one', async () => {
    const third: TMessage = {
      ...second,
      messageId: 'gallery-reply-3',
      content: [{ type: ContentTypes.TEXT, text: 'Picked up from the first answer.' }],
      createdAt: '2026-11-24T12:02:00.000Z',
    };
    stored = [prompt, reply, second];
    const calls = routes({
      'POST /api/agents/chat/agents': () => {
        stored = [prompt, reply, second, third];
        return settled;
      },
    });
    mount();
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_previous_sibling' }));
    fireEvent.click(await within(replyRow()).findByRole('button', { name: 'com_ui_continue' }));

    expect(await screen.findByText('Picked up from the first answer.')).toBeVisible();
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      isContinued: true,
      responseMessageId: `${reply.messageId}_`,
    });
  });

  it('keeps the cut-off reply and offers continue again when the server refuses it', async () => {
    const start = deferred();
    routes({
      'POST /api/agents/chat/agents': { status: 400, body: {}, pending: start.pending },
    });
    mount();
    await open();
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_continue' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: 'com_nav_stop_generating' })).toBeVisible();

    await act(async () => start.settle());
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_chat_rerun_failed');
    expect(within(replyById()).getByRole('button', { name: 'com_ui_continue' })).toBeVisible();
  });

  it('saves an edited prompt in place', async () => {
    const calls = routes({
      [`PUT /api/messages/${id}/${prompt.messageId}`]: { body: {} },
    });
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    const field = within(editor()).getByRole('textbox', { name: 'com_ui_message_input' });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: 'Which regions shrank?' } });
    expect(within(editor()).getByText('com_ui_unsaved_changes')).toBeVisible();
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_save' }));

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'com_ui_edit_message' })).toBeNull(),
    );
    expect(within(promptById()).getByTestId('message-body')).toHaveTextContent(
      'Which regions shrank?',
    );
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      text: 'Which regions shrank?',
    });
  });

  it('shows a save in progress, then keeps the draft when the server refuses it', async () => {
    const save = deferred();
    routes({
      [`PUT /api/messages/${id}/${prompt.messageId}`]: {
        status: 500,
        body: {},
        pending: save.pending,
      },
    });
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(within(editor()).getByRole('textbox'), {
      target: { value: 'Which regions shrank?' },
    });
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_save' }));
    expect(within(editor()).getByRole('button', { name: 'com_ui_saving' })).toBeDisabled();

    await act(async () => save.settle());
    expect(await within(editor()).findByRole('alert')).toHaveTextContent(
      'com_ui_save_message_error',
    );
    expect(within(editor()).getByRole('textbox')).toHaveValue('Which regions shrank?');
    expect(within(editor()).getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });

  it('sends an edited prompt again as a new branch with its files', async () => {
    const file = { file_id: 'brief', filename: 'brief.txt', type: 'text/plain' };
    stored = [{ ...prompt, files: [file] }, reply];
    const calls = routes({
      'POST /api/agents/chat/agents': () => {
        /* Saved under the id it was sent with, as LibreChat saves one. */
        const { messageId } = calls[calls.length - 1].body as Pick<TMessage, 'messageId'>;
        stored = [
          ...stored,
          {
            ...prompt,
            messageId,
            text: 'Which regions shrank?',
            createdAt: '2026-11-24T12:02:00.000Z',
          },
        ];
        return settled;
      },
    });
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(within(editor()).getByRole('textbox'), {
      target: { value: 'Which regions shrank?' },
    });
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_update_rerun' }));

    expect(await screen.findByText('Which regions shrank?')).toBeVisible();
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      agent_id: 'fixture-agent',
      text: 'Which regions shrank?',
      parentMessageId: Constants.NO_PARENT,
      files: [file],
    });
    const branches = within(rowOf('Which regions shrank?')).getByRole('navigation', {
      name: 'com_ui_sibling_navigation',
    });
    expect(within(branches).getByRole('status')).toHaveTextContent('2 / 2');
  });

  it.each([
    ['the server refuses it', { status: 400, body: {} }],
    ['the server never answers it', { status: 502, body: {} }],
  ])('keeps the editor and its text when %s', async (_, answer) => {
    const start = deferred();
    const calls = routes({
      'POST /api/agents/chat/agents': { ...answer, pending: start.pending },
    });
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(within(editor()).getByRole('textbox'), {
      target: { value: 'Which regions shrank?' },
    });
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_update_rerun' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    await act(async () => start.settle());

    await waitFor(() =>
      expect(within(editor()).getByRole('alert')).toHaveTextContent('com_ui_composer_send_failed'),
    );
    expect(within(editor()).getByRole('textbox')).toHaveValue('Which regions shrank?');
    fireEvent.keyDown(within(editor()).getByRole('textbox'), { key: 'Escape' });
    expect(screen.getByText(prompt.text)).toBeVisible();
  });

  it('closes the editor once the server runs the rerun, before its reply ends', async () => {
    routes({
      'POST /api/agents/chat/agents': {
        body: {
          streamId: id,
          conversationId: id,
          generationCreatedAt: 3000,
          generationProtocolVersion: 2,
          status: 'started',
        },
      },
    });
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(within(editor()).getByRole('textbox'), {
      target: { value: 'Which regions shrank?' },
    });
    fireEvent.click(within(editor()).getByRole('button', { name: 'com_ui_update_rerun' }));
    await waitFor(() => expect(Stream.opened).toHaveLength(1));
    await act(async () =>
      Stream.opened[0].write({
        created: true,
        message: { ...prompt, messageId: 'asked', text: 'Which regions shrank?' },
        turn: { responseMessageId: 'answer' },
      }),
    );
    expect(screen.queryByRole('region', { name: 'com_ui_edit_message' })).toBeNull();
    expect(screen.getByText('Which regions shrank?')).toBeVisible();
    expect(screen.getByRole('button', { name: 'com_nav_stop_generating' })).toBeVisible();

    /* The original prompt opens as it is stored, not with the text that was sent. */
    const branches = within(rowOf('Which regions shrank?')).getByRole('navigation', {
      name: 'com_ui_sibling_navigation',
    });
    fireEvent.click(within(branches).getByRole('button', { name: 'com_ui_previous_sibling' }));
    expect(await screen.findByText(prompt.text)).toBeVisible();
    expect(screen.queryByRole('region', { name: 'com_ui_edit_message' })).toBeNull();
  });

  it('closes the editor on Escape and keeps the prompt as it was', async () => {
    routes();
    mount();
    await open();
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    const field = within(editor()).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Draft' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'com_ui_edit_message' })).toBeNull();
    expect(screen.getByText(prompt.text)).toBeVisible();
  });

  it('rates a reply through the feedback route', async () => {
    const calls = routes({
      [`PUT /api/messages/${id}/${reply.messageId}/feedback`]: {
        body: { messageId: reply.messageId, conversationId: id, feedback: { rating: 'thumbsUp' } },
      },
    });
    mount();
    await open();
    fireEvent.click(within(replyRow()).getByRole('button', { name: 'com_ui_more_options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_feedback_positive' }));
    const ratings = await screen.findByRole('menu', { name: 'com_ui_feedback_positive' });
    fireEvent.click(
      await within(ratings).findByRole('menuitem', {
        name: 'com_ui_feedback_tag_accurate_reliable',
      }),
    );
    await waitFor(() =>
      expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
        feedback: { rating: 'thumbsUp', tag: 'accurate_reliable' },
      }),
    );
  });

  it('reopens the menu on the rating the server stored, and on none once cleared', async () => {
    const answers = [{ rating: 'thumbsUp', tag: 'accurate_reliable' }, undefined];
    const calls = routes({
      [`PUT /api/messages/${id}/${reply.messageId}/feedback`]: () => ({
        body: { messageId: reply.messageId, conversationId: id, feedback: answers.shift() },
      }),
    });
    mount();
    await open();
    const more = () => within(replyRow()).getByRole('button', { name: 'com_ui_more_options' });
    const puts = () => calls.filter((call) => call.method === 'PUT').length;

    fireEvent.click(more());
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_feedback_positive' }));
    const ratings = await screen.findByRole('menu', { name: 'com_ui_feedback_positive' });
    fireEvent.click(
      await within(ratings).findByRole('menuitem', {
        name: 'com_ui_feedback_tag_accurate_reliable',
      }),
    );
    await waitFor(() => expect(puts()).toBe(1));

    /* Closed and opened again, the menu draws the stored rating, not the one it mounted with. */
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(more());
    const rated = await screen.findByRole('menuitem', {
      name: 'com_ui_feedback_positive com_a11y_selected',
    });

    /* Its panel adds a note or removes the rating; the next opening offers both again. */
    fireEvent.click(rated);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_feedback_add_details' }));
    const dialog = await screen.findByRole('dialog', { name: 'com_ui_feedback' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'com_ui_feedback_remove_rating' }));
    await waitFor(() => expect(puts()).toBe(2));
    expect(calls.filter((call) => call.method === 'PUT')[1].body).toEqual({});
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(more());
    expect(await screen.findByRole('menuitem', { name: 'com_ui_feedback_positive' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /com_a11y_selected/ })).toBeNull();
  });

  it('leaves ratings out where the deployment turned them off', async () => {
    routes({ '/api/config': { body: { interface: { feedback: false } } } });
    mount();
    await open();
    expect(within(replyRow()).queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
    expect(within(replyRow()).getByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
  });

  it('leaves out an action the host turned off and keeps the rest', async () => {
    routes();
    mount({ messageActions: { edit: false, regenerate: false } });
    await open();
    expect(within(promptRow()).queryByRole('button', { name: 'com_ui_edit' })).toBeNull();
    expect(within(replyRow()).queryByRole('button', { name: 'com_ui_regenerate' })).toBeNull();
    expect(
      within(promptRow()).getByRole('button', { name: 'com_ui_copy_to_clipboard' }),
    ).toBeVisible();
  });

  it('leaves out Save and ratings for a backend without the routes that store them', async () => {
    mockBare = true;
    stored = [...gallery.messages, second];
    const calls = routes();
    mount();
    await open();
    expect(await screen.findByText('North led, then West.')).toBeVisible();
    const reply = within(rowOf('North led, then West.'));
    expect(reply.getByRole('button', { name: 'com_ui_copy_to_clipboard' })).toBeVisible();
    expect(reply.getByRole('button', { name: 'com_ui_regenerate' })).toBeVisible();
    expect(reply.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
    expect(screen.getByRole('navigation', { name: 'com_ui_sibling_navigation' })).toBeVisible();

    /* The prompt still edits, and reruns through the send every backend has. */
    fireEvent.click(within(promptRow()).getByRole('button', { name: 'com_ui_edit' }));
    const surface = within(editor());
    expect(surface.queryByRole('button', { name: 'com_ui_save' })).toBeNull();
    expect(surface.getByRole('button', { name: 'com_ui_rerun' })).toBeVisible();
    expect(surface.getByRole('textbox')).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Enter Meta+Enter Escape',
    );
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('draws read-only rows, without toolbar or branch switch, when the host asks', async () => {
    stored = [...gallery.messages, second];
    routes();
    mount({ messageActions: false });
    await open();
    expect(await screen.findByText('North led, then West.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'com_ui_copy_to_clipboard' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'com_ui_edit' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'com_ui_sibling_navigation' })).toBeNull();
  });
});
