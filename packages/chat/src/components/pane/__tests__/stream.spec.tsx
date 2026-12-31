/**
 * @jest-environment jsdom
 */
import { ContentTypes, Tools } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import { extendPartRenderers } from '../../partRenderers';
import { Stream } from '../../../__fixtures__/stream';
import ContentRow from '../../messages/ContentRow';
import { ChatPanel } from '../Panel';

/** Wrap the real row so its renders are counted. */
jest.mock('../../messages/ContentRow', () => {
  const actual = jest.requireActual('../../messages/ContentRow');
  return { ...actual, __esModule: true, default: jest.fn(actual.default) };
});

const id = 'long-chat';
const TURNS = 12;

const ask = (turn: number): TMessage => ({
  messageId: `prompt-${turn}`,
  conversationId: id,
  parentMessageId: turn === 0 ? '00000000-0000-0000-0000-000000000000' : `reply-${turn - 1}`,
  isCreatedByUser: true,
  text: `Question ${turn}`,
});
/** A settled reply holding a tool call, whose result the host draws. */
const answer = (turn: number): TMessage => ({
  messageId: `reply-${turn}`,
  conversationId: id,
  parentMessageId: `prompt-${turn}`,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: 'agent_analyst',
  text: '',
  content: [
    {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: `call-${turn}`,
        name: 'run_select_query',
        args: '{}',
        output: '[{"region":"North"}]',
        progress: 1,
      },
    },
    { type: ContentTypes.TEXT, text: `Answer ${turn}` },
  ],
  finish_reason: 'stop',
});
const settled = Array.from({ length: TURNS }, (_, turn) => [ask(turn), answer(turn)]).flat();
let stored: TMessage[];
const next = ask(TURNS);
const live = `reply-${TURNS}`;

const drawTable = jest.fn((callId: string | undefined) => (
  <table>
    <tbody>
      <tr>
        <td>{callId}</td>
      </tr>
    </tbody>
  </table>
));
const slots = {
  renderers: extendPartRenderers({
    tools: { run_select_query: ({ toolCallId }) => drawTable(toolCallId) },
  }),
};

function serve() {
  const routes: Partial<Record<string, unknown>> = {
    'GET /api/config': {},
    'GET /api/convos': {
      conversations: [{ conversationId: id, title: 'Long chat' }],
      nextCursor: null,
    },
    'GET /api/agents': { data: [{ id: 'agent_analyst', name: 'Analyst' }], has_more: false },
    [`GET /api/agents/chat/status/${id}`]: { active: false },
    'POST /api/agents/chat/agents': {
      streamId: id,
      conversationId: id,
      generationCreatedAt: 3000,
      generationProtocolVersion: 2,
    },
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    const body =
      pathname === `/api/messages/${id}` ? stored : routes[`${init?.method ?? 'GET'} ${pathname}`];
    return {
      ok: body != null,
      status: body ? 200 : 404,
      headers: new Headers(),
      json: async () => body ?? {},
    };
  };
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
}

/** The page's frames, which run only when a test says so. */
let frames: Map<number, FrameRequestCallback>;
const frame = () =>
  act(async () => {
    const due = [...frames.values()];
    frames.clear();
    for (const run of due) run(0);
  });

const delta = (text: string) => ({
  event: 'on_message_delta',
  data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
});
const write = (...chunk: object[]) => act(async () => Stream.opened[0].write(...chunk));
const row = () => document.getElementById(live);

/** Opens the long conversation and streams the start of a reply to a thirteenth turn. */
async function start() {
  render(
    <ChatPanel
      baseUrl="https://chat.example"
      sessionKey="session"
      headers={() => ({ Authorization: 'Bearer token' })}
      slots={slots}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Long chat' }));
  await screen.findByText(`Question ${TURNS - 1}`);
  expect(drawTable).toHaveBeenCalledWith('call-0');
  fireEvent.click(screen.getByTestId('chat-agent-picker'));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Analyst' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: next.text } });
  const send = screen.getByRole('button', { name: 'com_nav_send_message' });
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(() => expect(Stream.opened).toHaveLength(1));
  await write(
    {
      created: true,
      message: { ...next, responseMessageId: live },
      turn: { responseMessageId: live },
    },
    {
      event: 'on_run_step',
      data: {
        id: 'step',
        runId: live,
        index: 0,
        type: 'message_creation',
        stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
        usage: null,
      },
    },
    delta('So'),
  );
  await frame();
  expect(row()).toHaveTextContent('So');
  jest.mocked(ContentRow).mockClear();
  drawTable.mockClear();
}

const rendered = () => jest.mocked(ContentRow).mock.calls.map(([props]) => props.message.messageId);

const real = {
  fetch: globalThis.fetch,
  xhr: globalThis.XMLHttpRequest,
  request: globalThis.requestAnimationFrame,
  cancel: globalThis.cancelAnimationFrame,
};

beforeEach(() => {
  frames = new Map();
  let last = 0;
  globalThis.requestAnimationFrame = (run) => {
    frames.set(++last, run);
    return last;
  };
  globalThis.cancelAnimationFrame = (handle) => void frames.delete(handle);
  Stream.opened = [];
  stored = settled;
  localStorage.clear();
  serve();
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: Stream,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  globalThis.requestAnimationFrame = real.request;
  globalThis.cancelAnimationFrame = real.cancel;
  Object.defineProperty(globalThis, 'fetch', { value: real.fetch, configurable: true });
  Object.defineProperty(globalThis, 'XMLHttpRequest', { value: real.xhr, configurable: true });
});

describe('a streaming reply in ChatPanel', () => {
  it('renders no settled row, and its own row once a frame', async () => {
    await start();
    const shown = ['So'];
    for (let batch = 0; batch < 5; batch++) {
      for (let chunk = 0; chunk < 4; chunk++) {
        shown.push(` ${batch}.${chunk}`);
        await write(delta(` ${batch}.${chunk}`));
      }
      expect(rendered()).toHaveLength(batch);
      await frame();
      expect(row()).toHaveTextContent(shown.join(''));
    }
    expect(rendered()).toEqual(Array(5).fill(live));
    expect(drawTable).not.toHaveBeenCalled();
  });

  it('renders no settled row when a file arrives, nor for the tokens after it', async () => {
    await start();
    await write({
      event: 'attachment',
      data: {
        messageId: live,
        conversationId: id,
        toolCallId: 'call-live',
        file_id: 'file',
        filename: 'regions.csv',
        filepath: '/files/regions.csv',
        type: 'text/csv',
      },
    });
    expect(rendered()).toContain(live);
    await write(delta(' far'));
    await frame();
    expect(row()).toHaveTextContent('So far');
    expect(new Set(rendered())).toEqual(new Set([live]));
    expect(drawTable).not.toHaveBeenCalled();
  });

  it('shows the sources a running search finds later', async () => {
    const found = (...titles: string[]) => ({
      event: 'attachment',
      data: {
        messageId: live,
        conversationId: id,
        toolCallId: 'call-search',
        type: Tools.web_search,
        [Tools.web_search]: {
          turn: 0,
          organic: titles.map((title) => ({
            title,
            link: `https://${title.toLowerCase()}.example/report`,
            processed: true,
          })),
        },
      },
    });
    await start();
    await write(
      {
        event: 'on_run_step',
        data: {
          id: 'search',
          runId: live,
          index: 1,
          type: 'tool_calls',
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'call-search', name: 'web_search', args: '{"query":"growth"}' }],
          },
          usage: null,
        },
      },
      found('North'),
    );
    await frame();
    await write(found('North', 'West'));
    await frame();
    const sources = [...(row()?.querySelectorAll('img') ?? [])].map(({ src }) => src);
    expect(sources).toEqual([
      expect.stringContaining('north.example'),
      expect.stringContaining('west.example'),
    ]);
  });

  it('shows how far a running tool is, until the stream ends', async () => {
    await start();
    await write(
      {
        event: 'on_run_step',
        data: {
          id: 'export',
          runId: live,
          index: 1,
          type: 'tool_calls',
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'call-export', name: 'export_mcp_reports', args: '{}' }],
          },
          usage: null,
        },
      },
      {
        event: 'on_tool_progress',
        data: { tool_call_id: 'call-export', runId: live, progress: 1, message: 'Reading sales' },
      },
    );
    await frame();
    await waitFor(() => expect(row()).toHaveTextContent('Reading sales'));
    await act(async () => {
      Stream.opened[0].dispatchEvent(new Event('error'));
    });
    await waitFor(() => expect(row()).not.toHaveTextContent('Reading sales'));
  });

  it('shows a starting sandbox and the calls of a program, as the main chat does', async () => {
    await start();
    await write(
      {
        event: 'on_run_step',
        data: {
          id: 'program',
          runId: live,
          index: 1,
          type: 'tool_calls',
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [
              { id: 'call-program', name: 'run_tools_with_bash', args: '{"code":"total"}' },
            ],
          },
          usage: null,
        },
      },
      { event: 'on_sandbox_starting', data: { tool_call_id: 'call-program' } },
    );
    await frame();
    await waitFor(() => expect(row()).toHaveTextContent('com_ui_sandbox_starting'));
    const call = { tool_call_id: 'call-program', runId: live, call_id: 'c1', name: 'read_sales' };
    await write({ event: 'on_ptc_tool_call', data: { ...call, status: 'running' } });
    fireEvent.click(screen.getByRole('button', { name: /com_ui_sandbox_starting/ }));
    await waitFor(() => expect(row()).toHaveTextContent('read_sales'));
    await act(async () => {
      Stream.opened[0].dispatchEvent(new Event('error'));
    });
    await waitFor(() => expect(row()).not.toHaveTextContent('com_ui_sandbox_starting'));
  });

  it('keeps the words that were waiting on a frame when the stream drops', async () => {
    await start();
    await write(delta(' far'));
    expect(row()).not.toHaveTextContent('So far');
    await act(async () => {
      Stream.opened[0].dispatchEvent(new Event('error'));
    });
    expect(row()).toHaveTextContent('So far');
  });

  it('never draws words held for a frame over the reply saved by a run already over', async () => {
    await start();
    await write(delta(' far'));
    stored = [...settled, next, answer(TURNS)];
    /* The server has no such run any more, so the stop ends it with no last frame. */
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'com_nav_stop_generating' }));
    });
    await waitFor(() => expect(row()).toHaveTextContent(`Answer ${TURNS}`));
    await frame();
    expect(row()).toHaveTextContent(`Answer ${TURNS}`);
    expect(row()).not.toHaveTextContent('So far');
  });
});
